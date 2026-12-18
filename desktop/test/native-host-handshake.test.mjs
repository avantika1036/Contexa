import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const hostSourcePath = fileURLToPath(new URL('../native-host/ContexaNativeHost.cs', import.meta.url));

test('native host forwards the desktop host.ready handshake to Chrome before starting its message pump', async () => {
  const source = await readFile(hostSourcePath, 'utf8');
  const readyRead = source.indexOf('Dictionary<string, object> ready = ReadMessage(desktop);');
  const protocolCheck = source.indexOf('Number(ready, "protocolVersion") != ProtocolVersion', readyRead);
  const outputOpen = source.indexOf('Stream chromeOutput = Console.OpenStandardOutput();', readyRead);
  const readyForward = source.indexOf('WriteMessage(chromeOutput, ready, OutputLock);', outputOpen);
  const pumpStart = source.indexOf('new Thread(() => PumpDesktopMessages(desktop, chromeOutput))', readyForward);

  assert.ok(readyRead >= 0, 'native host must read the desktop handshake');
  assert.ok(protocolCheck > readyRead, 'native host must validate the handshake protocol version');
  assert.ok(outputOpen > protocolCheck, 'native host must open Chrome stdout before forwarding the handshake');
  assert.ok(readyForward > outputOpen, 'native host must forward host.ready over Chrome native messaging');
  assert.ok(pumpStart > readyForward, 'desktop message forwarding must start after the initial handshake is sent');
});
