$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ContexaBasicWindowEnumerator {
  public sealed class WindowInfo {
    public int pid { get; set; }
    public string processName { get; set; }
    public string title { get; set; }
    public string windowId { get; set; }
    public bool foreground { get; set; }
    public int foregroundProcessId { get; set; }
    public string foregroundWindowId { get; set; }
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  public static List<WindowInfo> GetWindows() {
    var rows = new List<WindowInfo>();
    IntPtr foregroundHandle = GetForegroundWindow();
    IntPtr foregroundRoot = GetAncestor(foregroundHandle, 2); // GA_ROOT
    uint foregroundPid;
    GetWindowThreadProcessId(foregroundHandle, out foregroundPid);
    string foregroundRootId = foregroundRoot == IntPtr.Zero ? "" : foregroundRoot.ToInt64().ToString();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      int length = GetWindowTextLength(hWnd);
      if (length <= 0) return true;
      var title = new StringBuilder(length + 1);
      GetWindowText(hWnd, title, title.Capacity);
      if (title.Length == 0) return true;
      uint processId;
      GetWindowThreadProcessId(hWnd, out processId);
      try {
        using (var process = Process.GetProcessById((int)processId)) {
          rows.Add(new WindowInfo {
            pid = (int)processId,
            processName = process.ProcessName,
            title = title.ToString(),
            windowId = hWnd.ToInt64().ToString(),
            // The exact foreground HWND and its GA_ROOT are authoritative. Do not
            // mark the owner window as foreground too; popups can have a different owner.
            foreground = hWnd == foregroundHandle
              || (foregroundRoot != IntPtr.Zero && hWnd == foregroundRoot),
            foregroundProcessId = (int)foregroundPid,
            foregroundWindowId = foregroundRootId
          });
        }
      } catch { }
      return true;
    }, IntPtr.Zero);
    return rows;
  }
}
'@

function ConvertTo-ContexaJsonString {
  param(
    [AllowNull()]
    [string]$Value
  )

  if ($null -eq $Value) { return 'null' }

  $builder = New-Object System.Text.StringBuilder
  [void]$builder.Append('"')

  for ($index = 0; $index -lt $Value.Length; $index++) {
    $character = $Value[$index]
    $code = [int][char]$character

    if ($code -eq 34) {
      [void]$builder.Append('\"')
    } elseif ($code -eq 92) {
      [void]$builder.Append('\\')
    } elseif ($code -eq 8) {
      [void]$builder.Append('\b')
    } elseif ($code -eq 9) {
      [void]$builder.Append('\t')
    } elseif ($code -eq 10) {
      [void]$builder.Append('\n')
    } elseif ($code -eq 12) {
      [void]$builder.Append('\f')
    } elseif ($code -eq 13) {
      [void]$builder.Append('\r')
    } elseif ($code -lt 32) {
      [void]$builder.Append(('\u{0:x4}' -f $code))
    } else {
      [void]$builder.Append($character)
    }
  }

  [void]$builder.Append('"')
  return $builder.ToString()
}

$rows = [ContexaBasicWindowEnumerator]::GetWindows()
$serializedRows = New-Object 'System.Collections.Generic.List[string]'

foreach ($row in $rows) {
  $pidJson = ([int]$row.pid).ToString([System.Globalization.CultureInfo]::InvariantCulture)
  $foregroundJson = 'false'
  if ([bool]$row.foreground) { $foregroundJson = 'true' }
  $foregroundProcessIdJson = ([int]$row.foregroundProcessId).ToString([System.Globalization.CultureInfo]::InvariantCulture)

  $serializedRow = '{' +
    '"pid":' + $pidJson +
    ',"processName":' + (ConvertTo-ContexaJsonString ([string]$row.processName)) +
    ',"title":' + (ConvertTo-ContexaJsonString ([string]$row.title)) +
    ',"windowId":' + (ConvertTo-ContexaJsonString ([string]$row.windowId)) +
    ',"foreground":' + $foregroundJson +
    ',"foregroundProcessId":' + $foregroundProcessIdJson +
    ',"foregroundWindowId":' + (ConvertTo-ContexaJsonString ([string]$row.foregroundWindowId)) +
    '}'

  [void]$serializedRows.Add($serializedRow)
}

$json = '[' + [string]::Join(',', $serializedRows.ToArray()) + ']'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$bytes = $utf8.GetBytes($json)
$standardOutput = [Console]::OpenStandardOutput()
$standardOutput.Write($bytes, 0, $bytes.Length)
$standardOutput.Flush()
