import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('native mute probe scans all accessible control types and reports only aggregate diagnostics', async () => {
  const source = await readFile(new URL('../meeting-mic-state-snapshot.ps1', import.meta.url), 'utf8');

  assert.match(source, /Condition\]::TrueCondition/);
  assert.match(source, /\$result\.controlsScanned\s*\+=\s*\$matches\.Count/);
  assert.match(source, /\$result\.controlTypeCounts/);
  assert.match(source, /\$result\.classNameCounts/);
  assert.match(source, /ControlType\.ProgrammaticName/);
  assert.match(source, /\$result\.muteLikeControls\s*\+=\s*1/);
  assert.match(source, /\$result\.classifiedStates\s*=\s*\$states\.Count/);
  assert.match(source, /\[string\]\$element\.Current\.HelpText/);
  assert.match(source, /\[string\]\$element\.Current\.ItemStatus/);
  assert.match(source, /\$root\.FindAll\(/);
  assert.match(source, /EnumChildWindows/);
  assert.match(source, /GetChildren\(\$parentHandle\)/);
  assert.doesNotMatch(source, /\$child\.Current\.ProcessId/);
  assert.match(source, /TargetProcessId/);
  assert.match(source, /\$result\.windowsScanned\s*=\s*\$scanWindows\.Count/);
  assert.match(source, /TogglePattern\]::Pattern/);
  assert.match(source, /TextPattern\]::Pattern/);
  assert.match(source, /FindText\('currently unmuted'/);
  assert.match(source, /FindText\('currently muted'/);
  assert.match(source, /currently\).*\\s\+muted/);
  assert.match(source, /currently\).*\\s\+unmuted/);
  assert.match(source, /ToggleState\]::On/);
  assert.match(source, /AutomationProperty\]::LookupById\(30090\)/);
  assert.match(source, /legacyPropertyId in @\(30092, 30093, 30094, 30097, 30100\)/);
  assert.doesNotMatch(source, /LegacyIAccessiblePattern\]::Pattern/);
  assert.match(source, /ValuePattern\]::Pattern/);
  assert.match(source, /Current\.AutomationId/);
  assert.doesNotMatch(source, /\$result\.[A-Za-z]+\s*=\s*\$automationName/);
  assert.doesNotMatch(source, /Current\.IsOffscreen/);
  assert.doesNotMatch(source, /\$result\.[A-Za-z]+\s*=\s*\$name/);
});

test('desktop mute probe receives the captured app PID for sibling-window inspection', async () => {
  const source = await readFile(new URL('../main.mjs', import.meta.url), 'utf8');
  assert.match(source, /'-TargetProcessId',\s*String\(capture\.processId\)/);
  assert.match(source, /isWebex\s*\?\s*'webex-uia-snapshot\.ps1'\s*:\s*'meeting-mic-state-snapshot\.ps1'/);
  assert.match(source, /normalizeMeetingMicState\(isWebex\s*\?\s*result\.microphoneState\s*:\s*result\.state\)/);
  assert.match(source, /text=\$\{Number\(result\?\.textPatternControls\)/);
  assert.match(source, /result\?\.controlTypeCounts/);
  assert.match(source, /result\?\.classNameCounts/);
  assert.match(source, /\$\{name\}=\$\{Number\(count\)\s*\|\|\s*0\}/);
});

test('native mute probe does not capture screen pixels or run OCR', async () => {
  const source = await readFile(new URL('../meeting-mic-state-snapshot.ps1', import.meta.url), 'utf8');

  assert.doesNotMatch(source, /CopyFromScreen|Windows\.Media\.Ocr|OcrEngine/);
});


test('native mute polling is skipped only for Zoom Desktop, not browser Zoom or other native providers', async () => {
  const source = await readFile(new URL('../main.mjs', import.meta.url), 'utf8');
  assert.match(source, /capture\.browserTabCaptureOnly \|\| !shouldTrackMeetingMicState\(capture\)/);
  assert.match(source, /if \(!isZoomDesktopCapture\(currentCapture\)\) applyMeetingMicState\('unknown'\)/);
  assert.match(source, /if \(!browserTabCaptureOnly && !isZoomDesktopCapture\(currentCapture\)\)/);
  assert.match(source, /meetingAppMuteState: isZoomDesktopCapture\([\s\S]*?\? 'not_tracked' : 'unknown'/);
});
