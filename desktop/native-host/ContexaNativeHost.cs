using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class ContexaNativeHost
{
    private const int MaxFrameBytes = 256 * 1024;
    private const int ProtocolVersion = 1;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxFrameBytes };
    private static readonly object OutputLock = new object();
    private static volatile bool stopping;
    private static volatile string activeCaptureId = null;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct PROCESSENTRY32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static uint GetChromeBrowserProcessId()
    {
        const uint TH32CS_SNAPPROCESS = 0x00000002;
        const int MaxParentDepth = 32;
        using (Process current = Process.GetCurrentProcess())
        {
            IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1))
                throw new InvalidOperationException("Could not inspect the Chrome process tree.");
            try
            {
                var processes = new Dictionary<uint, PROCESSENTRY32>();
                PROCESSENTRY32 entry = new PROCESSENTRY32();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if (Process32First(snapshot, ref entry))
                {
                    do
                    {
                        processes[entry.th32ProcessID] = entry;
                    } while (Process32Next(snapshot, ref entry));
                }

                if (!processes.TryGetValue((uint)current.Id, out entry))
                    throw new InvalidOperationException("Could not find the native host in the Windows process list.");

                uint parentId = entry.th32ParentProcessID;
                uint chromeProcessId = 0;
                for (int depth = 0; depth < MaxParentDepth && parentId != 0; depth++)
                {
                    if (!processes.TryGetValue(parentId, out entry)) break;
                    if (String.Equals(entry.szExeFile, "chrome.exe", StringComparison.OrdinalIgnoreCase))
                        chromeProcessId = entry.th32ProcessID;
                    else if (chromeProcessId != 0)
                        return chromeProcessId;
                    parentId = entry.th32ParentProcessID;
                }

                if (chromeProcessId != 0) return chromeProcessId;
            }
            finally { CloseHandle(snapshot); }
        }
        throw new InvalidOperationException("Could not find a Chrome browser process in the native host's parent process tree.");
    }

    private static byte[] ReadExact(Stream stream, int count)
    {
        byte[] bytes = new byte[count];
        int offset = 0;
        while (offset < count)
        {
            int read = stream.Read(bytes, offset, count - offset);
            if (read <= 0) return null;
            offset += read;
        }
        return bytes;
    }

    private static Dictionary<string, object> ReadMessage(Stream stream)
    {
        byte[] lengthBytes = ReadExact(stream, 4);
        if (lengthBytes == null) return null;
        int length = BitConverter.ToInt32(lengthBytes, 0);
        if (length <= 0 || length > MaxFrameBytes) throw new InvalidDataException("Invalid native messaging frame length.");
        byte[] payload = ReadExact(stream, length);
        if (payload == null) throw new EndOfStreamException("Native messaging frame ended unexpectedly.");
        return Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(payload));
    }

    private static void WriteMessage(Stream stream, Dictionary<string, object> message, object writeLock)
    {
        byte[] payload = Encoding.UTF8.GetBytes(Json.Serialize(message));
        if (payload.Length <= 0 || payload.Length > MaxFrameBytes) throw new InvalidDataException("Outgoing native message is too large.");
        byte[] length = BitConverter.GetBytes(payload.Length);
        lock (writeLock)
        {
            stream.Write(length, 0, length.Length);
            stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }
    }

    private static Dictionary<string, object> ReadBridgeConfig()
    {
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (String.IsNullOrWhiteSpace(local)) local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string configPath = Path.Combine(local, "Contexa", "tab-audio-bridge.json");
        if (!File.Exists(configPath)) throw new FileNotFoundException("Contexa Desktop's audio bridge is not running. Open Contexa Desktop and retry.");
        return Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(configPath, Encoding.UTF8));
    }

    private static string Text(Dictionary<string, object> value, string key)
    {
        object result;
        return value != null && value.TryGetValue(key, out result) ? Convert.ToString(result) : "";
    }

    private static int Number(Dictionary<string, object> value, string key)
    {
        object result;
        int parsed;
        return value != null && value.TryGetValue(key, out result) && Int32.TryParse(Convert.ToString(result), out parsed) ? parsed : 0;
    }

    private static Dictionary<string, object> Message(string type, string code, string text)
    {
        return new Dictionary<string, object> { { "type", type }, { "code", code }, { "message", text } };
    }

    private static void PumpDesktopMessages(NetworkStream desktop, Stream chromeOutput)
    {
        try
        {
            while (!stopping)
            {
                Dictionary<string, object> message = ReadMessage(desktop);
                if (message == null) break;
                string type = Text(message, "type");
                if (type == "capture.attach") activeCaptureId = Text(message, "captureId");
                if (type == "capture.pause" || type == "tab.revoked" || type == "host.shutdown") activeCaptureId = null;
                WriteMessage(chromeOutput, message, OutputLock);
                if (type == "host.shutdown") break;
            }
        }
        catch (Exception)
        {
            if (!stopping) WriteMessage(chromeOutput, Message("host.error", "desktop_bridge_disconnected", "The Contexa desktop audio bridge disconnected."), OutputLock);
        }
        finally { stopping = true; }
    }

    private static void Run(string[] args)
    {
        string extensionOrigin = args.Length > 0 ? args[0].TrimEnd('/') : "";
        string extensionId = extensionOrigin.StartsWith("chrome-extension://", StringComparison.Ordinal)
            ? extensionOrigin.Substring("chrome-extension://".Length) : "";
        if (extensionId.Length != 32) throw new InvalidOperationException("Chrome did not provide a valid extension origin. Reinstall the Contexa native host.");
        for (int i = 0; i < extensionId.Length; i++)
            if (extensionId[i] < 'a' || extensionId[i] > 'p') throw new InvalidOperationException("Chrome provided an invalid extension ID.");

        uint browserPid = GetChromeBrowserProcessId();
        Dictionary<string, object> config = ReadBridgeConfig();
        string host = Text(config, "host");
        int port = Number(config, "port");
        string token = Text(config, "token");
        int version = Number(config, "protocolVersion");
        if (host != "127.0.0.1" || port < 1 || port > 65535 || token.Length != 64 || version != ProtocolVersion)
            throw new InvalidDataException("Contexa's local audio bridge configuration is invalid. Restart Contexa Desktop.");

        using (TcpClient tcp = new TcpClient())
        {
            tcp.NoDelay = true;
            tcp.Connect(host, port);
            using (NetworkStream desktop = tcp.GetStream())
            {
                Dictionary<string, object> hello = new Dictionary<string, object> {
                    { "type", "host.hello" }, { "token", token }, { "extensionOrigin", extensionOrigin },
                    { "browserPid", (int)browserPid }, { "protocolVersion", ProtocolVersion }
                };
                WriteMessage(desktop, hello, new object());
                Dictionary<string, object> ready = ReadMessage(desktop);
                if (ready == null || Text(ready, "type") != "host.ready")
                    throw new InvalidOperationException("Contexa Desktop rejected the Chrome native host connection.");
                if (Number(ready, "protocolVersion") != ProtocolVersion)
                    throw new InvalidDataException("Contexa Desktop returned an incompatible native-host protocol version.");

                Stream chromeInput = Console.OpenStandardInput();
                Stream chromeOutput = Console.OpenStandardOutput();

                // The extension is waiting for this initial handshake on Chrome's native-messaging
                // stdout. The desktop's host.ready response must be forwarded before the port can
                // be considered connected; otherwise the service worker times out even though the
                // TCP relay and native host have successfully authenticated each other.
                WriteMessage(chromeOutput, ready, OutputLock);

                Thread responseThread = new Thread(() => PumpDesktopMessages(desktop, chromeOutput));
                responseThread.IsBackground = true;
                responseThread.Start();

                try
                {
                    while (!stopping)
                    {
                        Dictionary<string, object> message = ReadMessage(chromeInput);
                        if (message == null) break;
                        string type = Text(message, "type");
                        if (type == "tab.authorize")
                        {
                            message["browserPid"] = (int)browserPid;
                            WriteMessage(desktop, message, desktop);
                        }
                        else if (type == "tab.update" || type == "tab.revoke")
                        {
                            WriteMessage(desktop, message, desktop);
                        }
                        else if (type == "audio.chunk")
                        {
                            if (String.IsNullOrEmpty(activeCaptureId) || Text(message, "captureId") != activeCaptureId) continue;
                            if (Text(message, "format") != "s16le" || Number(message, "sampleRate") != 48000 || Number(message, "channels") != 1)
                                throw new InvalidDataException("Chrome sent an unsupported audio format.");
                            string data = Text(message, "data");
                            if (data.Length > 70 * 1024) throw new InvalidDataException("Chrome audio frame is too large.");
                            WriteMessage(desktop, message, desktop);
                        }
                        else if (type == "meeting.mic_state")
                        {
                            if (String.IsNullOrEmpty(activeCaptureId) || Text(message, "captureId") != activeCaptureId) continue;
                            string state = Text(message, "state");
                            if (state != "muted" && state != "unmuted" && state != "unknown") continue;
                            WriteMessage(desktop, message, desktop);
                        }
                        else if (type == "host.ping")
                        {
                            WriteMessage(desktop, message, desktop);
                        }
                    }
                }
                finally
                {
                    stopping = true;
                    try { WriteMessage(desktop, new Dictionary<string, object> { { "type", "tab.revoke" }, { "reason", "native_port_closed" } }, desktop); }
                    catch { }
                    tcp.Close();
                    responseThread.Join(1000);
                }
            }
        }
    }

    public static int Main(string[] args)
    {
        try { Run(args); return 0; }
        catch (Exception ex)
        {
            try
            {
                Stream output = Console.OpenStandardOutput();
                WriteMessage(output, Message("host.error", "native_host_start_failed", ex.Message), OutputLock);
            }
            catch { }
            return 1;
        }
    }
}
