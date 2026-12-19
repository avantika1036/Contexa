# Audio capture troubleshooting

## No meeting is detected

- Confirm Auto Capture was explicitly enabled from the Contexa tray menu and is not paused.
- Join the meeting in a supported Zoom, Teams, Webex or browser meeting window. Detection relies on process names and window titles; localized or changed titles may need a rule update.
- Open the Contexa window or tray menu and confirm PostgreSQL and FastAPI are running.
- The monitor intentionally does not start on a generic browser window or app home screen.

## One Google Meet appears as two Contexa meetings

Google Meet can first expose a generic browser title (`Google Meet`) and only later include its call code (for example, `Meet - abc-defg-hij`). Contexa treats that same-process title change as an identity upgrade and keeps the existing session. A different explicit Meet call code is still treated as a new meeting. If this happens again, capture the desktop log around the `Automatic meeting capture started/stopped` messages and check whether the PID stayed the same.

## Meeting detected, but there is no transcript

- Confirm `DEEPGRAM_API_KEY` is set in the repository-root `.env` and restart Contexa/FastAPI after changing it.
- Make sure the selected meeting app is producing audio through a Windows output endpoint.
- In Windows Settings, allow microphone access for desktop applications and choose a working microphone.
- Inspect the backend terminal/log for `Deepgram stream started`, `Deepgram transcript received`, and any `transcription.error` message. A connected WebSocket does not prove audible speech was present.
- Very short audio chunks often correspond to silence. Contexa suppresses sustained near-silence in the desktop app to reduce useless streaming.

## Your voice or remote participants are missing

The desktop app keeps meeting/tab audio and the microphone on separate channels. Check both the Windows default/selected microphone and the meeting app's output device. Use a headset to reduce echo. Mixed audio diarization is approximate and can assign uncertain speaker IDs; it is not equivalent to separate per-speaker audio tracks.

For Chrome meetings, browser-wide process-loopback is disabled. Explicitly authorize a detected meeting tab with the Contexa toolbar extension. Authorization lasts only for the current Chrome and Contexa session; restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. The sidebar explains when meeting-tab audio is not connected and says only microphone audio is available until you authorize it. While both apps remain open, click later meeting invitation links normally, even if they open a new tab: when the prior meeting has ended, Contexa recognizes supported invitation URLs, moves the invite into the already-authorized tab and closes the duplicate tab. No URL copying or per-meeting extension click is needed for those sequential meetings. The badge shows `LIVE` while a matching session is forwarding audio and `ARMED` while the tab is waiting for the next meeting. If another meeting is still active, Contexa does not navigate its tab away; the newly opened invite waits until the previous session ends. The sidebar should show `Meeting-tab audio connected` during the meeting. Other browsers are currently microphone-only rather than falling back to broad process capture. Native meeting clients continue to use the existing process-loopback path until their isolated integrations are implemented.

`Meeting-tab audio connected` confirms that the authorized tab stream is attached; it does not confirm that sound is currently present. `Meeting audio: not detected` means no audio above the activity threshold has arrived recently. The microphone is forwarded only when Contexa verifies the meeting's mute control as unmuted. Unknown, conflicting, or stale mute evidence intentionally blocks microphone forwarding. For Chrome meetings, reload the Contexa extension from `chrome://extensions` and reauthorize the meeting tab if the state remains unverified; the observer checks matching provider frames as well as the top-level page, and the extension service-worker console logs injection failures. For Zoom, Webex, and Teams desktop meetings, Contexa checks accessible mute controls across the app's top-level and child windows and reads UI Automation, legacy accessibility, toggle/value, and narrowly matched status-text patterns. The log's `windows`, `controls`, `mute_like`, `legacy`, `toggle`, `text`, and `classified` counts help diagnose unavailable accessibility evidence. The desktop audio meter is measured after this safety gate: `mic_state=unknown` with zero mic levels means microphone samples were not forwarded, not that Contexa verified silence from the physical microphone. For a Teams title-mismatch error, select the active Teams meeting tab and click the extension; this explicit authorization remains bound to that tab and still checks the browser process and detected native window.

## Consent and stopping

Auto Capture is off until enabled after the consent prompt. Pause it anytime from the tray menu. Raw audio is processed in memory and streamed to Deepgram, not written to local audio files. The microphone can pick up other people in the room while a meeting is active; tell participants and obtain any required permission.

## Split-channel capture (desktop + local microphone)

The Windows desktop capture path sends 48 kHz signed 16-bit PCM with two channels. Channel 0 contains the authorized Chrome meeting-tab stream when the extension is connected, or the native meeting application's process audio for supported native clients; channel 1 contains the local microphone. Other browser processes do not use process-loopback and remain microphone-only until isolated tab integrations exist. Deepgram receives `channels=2&multichannel=true`, so the sources are transcribed independently rather than mixed into one stream. Saved transcript segments store the provider's `audio_channel` value (`0` for meeting/tab audio, `1` for the local microphone) when returned. A new additive Alembic migration creates this nullable field; existing transcript data is retained.

The app deliberately refuses to claim capture started if the microphone API does not produce actual buffers within four seconds. Check Windows microphone privacy permissions and the selected/default input device. In the desktop log, `Microphone reader started` confirms initialization; `Audio channel activity` reports separate meeting and microphone activity counts. `Deepgram transcript received` confirms result events are coming back.

Capture is limited to recognized meeting windows while Auto Capture is enabled, not a strict semantic detector of whether every spoken word is meeting-related. The physical microphone is active for the recognized meeting window so the local speaker can be transcribed. Chrome tab audio requires explicit authorization for the current Chrome and Contexa session. Restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. After authorization, Contexa can adopt recognized meeting invitation links that open in new tabs into the already-authorized tab once the previous meeting has ended; it opens the PCM forwarding gate only while that exact authorized tab is attached to a matching active meeting session. The stream remains in memory in Chrome while armed so normal playback continues, but no tab-audio PCM is forwarded for transcription between meetings. Browser-wide process audio is disabled for all browser processes. Revoke a tab from the extension or quit Contexa when you no longer want that tab authorized.

## "No audio backend available" or "microphone produced no audio buffers"

Two separate causes have been seen on Windows:

1. **Missing native addon.** `@audio/mic` loads its Windows addon from `@audio/mic-win32-x64`.
   An old lockfile pinned that package to the empty placeholder version `0.0.0`, so `mic.node`
   was missing. `desktop/package.json` now requires `@audio/mic` and `@audio/mic-win32-x64`
   `^1.4.0`. Check with:

   ```powershell
   Set-Location .\desktop
   npm ls @audio/mic @audio/mic-win32-x64
   Test-Path .\node_modules\@audio\mic-win32-x64\mic.node
   ```

2. **One buffer, then silence.** `@audio/mic` returns a single chunk per `read()` call. Capture
   code that registers its callback once receives about 20 ms of audio and then nothing, which
   looks exactly like a blocked microphone. `desktop/mic-reader.mjs` re-arms the read after
   every chunk. If you ever see "no audio buffers within 4 seconds" again, first rule out
   Windows privacy settings (Settings > Privacy & security > Microphone, including "Let desktop
   apps access your microphone"), the default input device, and exclusive-mode apps.

## Live transcript updates in the Electron desktop window

The native Electron capture process owns the Deepgram WebSocket. Deepgram sends interim (`is_final=false`) results before finalizing a phrase. Electron forwards these events to the React renderer through a narrowly scoped preload IPC subscription. The renderer filters events by the currently selected meeting ID, shows interim text immediately, and continues polling the transcript REST endpoint for persisted/finalized segments. This prevents the UI from waiting only for finalized database rows while a participant is still speaking.

The backend logs a privacy-safe `Deepgram interim transcript update` heartbeat at most once every two seconds when non-empty interim text arrives. It logs finalized results separately. If audio chunks are forwarded but there are no interim heartbeats, investigate the audio stream format, channel activity and Deepgram connection; if interim heartbeats are present but the UI does not update, inspect the Electron renderer/IPC bridge and selected meeting ID.

Deepgram `endpointing=300` is retained: it finalizes a phrase after a 300 ms pause. Interim updates should arrive before that finalization; a long continuous utterance may therefore produce one final segment only after a pause, while its interim text should still be visible in Contexa.

## Browsing older meetings during a live call

The meeting list continues refreshing in the background. Automatic selection follows a detected live meeting until the user manually clicks a history item. After a manual selection, polling no longer forcibly switches the workspace back to the live meeting. Capture continues independently in Electron; select the active meeting in history to return to its live transcript.

## HTTP 405 from `/api/meetings/auto`

This usually means the local FastAPI process answering port 8000 is an older process that does not have the Phase 1 idempotent endpoint loaded. The desktop now falls back to the legacy `POST /api/meetings` endpoint so capture can continue and emits a warning. The fallback preserves in-process session continuity but cannot provide database-backed deduplication across an Electron restart. Stop the old FastAPI process from this project's `backend/.venv` and relaunch Contexa to load the new endpoint.

## Chrome meeting-tab extension and native host

If Contexa detects a Chrome meeting but the sidebar continues to say that it is waiting for the extension:

1. Confirm the Contexa Desktop window is open and Auto Capture is enabled.
2. Open `chrome://extensions`; ensure the unpacked Contexa extension is enabled and loaded from `C:\Work\Contexa\desktop\chrome-extension`.
3. Confirm the Native Messaging host was installed for the extension's current ID by running `desktop\Install-ContexaChromeNativeHost.ps1` again with that exact 32-character ID.
4. Restart Chrome and Contexa Desktop after installing or changing the extension ID.
5. Join a supported HTTPS meeting page in Chrome, wait for Contexa to create the meeting session, then click the Contexa extension action on that exact tab to authorize it for the current Chrome and Contexa session.
6. Confirm the extension badge displays `LIVE` and the sidebar reports `Meeting-tab audio connected`.
7. End that meeting from Webex/Meet/Zoom/Teams or Contexa. While Chrome and Contexa remain open, click a fresh invitation link that opens a new tab. Contexa should move the URL into the already-authorized tab, close the duplicate tab, and attach audio when the next meeting is detected. You should not need to copy the URL or click the extension again. Restarting either app, closing the authorized tab, or moving it to another Chrome window requires authorization again. Up to eight tabs can remain separately authorized; click the extension on an authorized tab to revoke it.

If authorization fails, hover the red `!` extension badge for the specific reason, or open `chrome://extensions`, enable Developer mode, and inspect the Contexa service worker console for `[Contexa] Tab authorization failed`. Switch to the exact detected meeting tab and retry. Initial authorization checks the owning browser PID and provider domain, plus the normalized tab/window title where applicable; clicking the extension on an active Teams tab uses the explicit active-tab authorization described above. Reuse is limited to the same Chrome tab, browser window and native HWND; moving a tab to another browser window requires fresh authorization. If Chrome reports that the native host could not start, check the registered host manifest under `%LOCALAPPDATA%\Contexa\ContexaNativeMessagingHost.json` and the current-user registry key `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.contexa.meeting_audio`. Restart Contexa to refresh the local bridge token/config file.

The Chrome extension requires one toolbar click for the initial tab authorization because Chrome's tab-capture permission is user-gesture initiated. Contexa then adopts supported new-tab meeting invitation links into the already-authorized tab after the preceding session ends. Chrome documents that a tab capture is maintained across page navigations in the same tab and stops when the tab is closed or the extension closes its stream. Contexa keeps that stream armed across meetings in the authorized tab, but closes the PCM forwarding gate when no matching Contexa meeting session is active. Chrome also suppresses the tab's ordinary playback during capture unless the extension routes the stream back to the audio destination; Contexa's worklet performs that pass-through while creating the separate mono PCM capture channel.
