

# Phase 3 — Audio capture architecture

## Goal

Capture only the meeting-related audio source that the user has authorized, keep the local microphone separate, and deliver both sources through the existing real-time transcription pipeline.

## Current increment: Chrome meeting-tab capture

This first Phase 3 increment adds a Manifest V3 Chrome extension and a Windows Native Messaging relay.

1. Contexa Desktop continues to detect the active meeting window and creates the existing meeting session.
2. For a Chrome-owned meeting, process-level loopback is disabled. The meeting-audio queue remains silent until a tab source is attached; the microphone remains on its own channel.
3. The user explicitly authorizes a detected meeting tab from the toolbar. Chrome requires a user gesture to start its tab stream. The authorization lasts for the current Chrome and Contexa session; restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. The extension keeps the stream alive in the authorized tab while both apps remain open.
4. When a supported meeting invitation opens in a new tab, the extension recognizes the provider-specific meeting URL. If the authorized tab is idle and Contexa has signaled that the previous meeting ended, it navigates the authorized tab to the new invitation and closes the duplicate tab. Chrome maintains tab capture across navigation in that same tab. The new meeting then attaches automatically. If another meeting is still active, the invitation is held pending and is not allowed to interrupt it.
5. The extension requests a short-lived tab stream ID, consumes it in the shared offscreen document, and processes the tab audio in an AudioWorklet. Up to eight tabs can remain separately authorized.
6. The worklet downmixes the capture source to mono, converts it to signed 16-bit PCM, and uses a streaming resampler to produce 48 kHz / 100 ms frames. The output path remains connected to the audio destination so that tab audio remains audible to the user; stereo playback is preserved while the captured channel is downmixed.
7. The extension connects to `com.contexa.meeting_audio` with Chrome Native Messaging. The native host resolves the top-level Chrome browser PID from its parent process tree and forwards framed messages to a loopback-only TCP bridge inside Contexa Desktop.
8. The bridge authenticates each host with a per-launch random token. Initial authorization validates the browser PID, provider, HTTPS URL and normalized title against the detected Contexa meeting, then binds the consent to the exact Chrome tab, Chrome browser window and native browser HWND.
9. When a matching Contexa meeting session starts, the desktop opens a per-session audio gate and attaches the previously authorized tab automatically. When the meeting stops, the gate closes; the tab stream and authorization remain armed for the next meeting in that same tab. No PCM frames are forwarded while the gate is closed.
10. Accepted tab samples enter the existing `appQueue`. The current mixer writes meeting/tab audio to channel 0 and microphone audio to channel 1, then uses the existing FramePacer and FastAPI/Deepgram WebSocket.

## Privacy and safety properties

- Chrome process-loopback is disabled for Chrome meetings. There is no ambient browser-wide audio fallback.
- A new tab stream begins only after an explicit user gesture authorizes a tab. Contexa never attempts silent capture of an arbitrary new tab.
- Each authorized tab remains visible as `ARMED`; it changes to `LIVE` only while its matching Contexa meeting session is forwarding audio.
- The offscreen document keeps tab playback audible, but its PCM worklet output is gated off unless the desktop attaches that exact tab to a current meeting session.
- The desktop bridge listens only on `127.0.0.1` and requires a random token from the current desktop process. It sends only meeting-active/terminal-stop state to the extension; meeting IDs, titles and invitation URLs are not part of this global state message.
- The extension does not read Gmail, Calendar, WhatsApp or other source-page contents. It only recognizes supported HTTPS meeting invitation URLs on the meeting-provider domains already listed in its host permissions; full invitation URLs are not logged.
- Initial authorization validates the current detected meeting, top-level browser PID and provider. For Google Meet, it matches the call code in the tab URL to the detected meeting identity, since Meet's browser-window title and tab title can differ. Other providers also require the normalized title to match. Later attachments require the same tab, Chrome browser window, native HWND, top-level browser PID and provider. A different tab or browser window cannot inherit that authorization.
- Up to eight tabs can remain separately authorized. Only one matching tab source is attached to a given active meeting capture at a time.
- Closing a tab, moving it to another browser window, revoking its extension authorization, disconnecting the native host, or quitting Contexa stops its stream. Restarting Chrome or Contexa requires the user to authorize the tab again.
- Tab audio is sent as mono 48 kHz signed 16-bit PCM. The microphone retains its separate channel.
- The extension routes captured audio back to the audio output so capture does not silence meeting playback.
- Raw audio is streamed for transcription and is not stored locally by this path.
- Users remain responsible for informing participants and obtaining any required consent.

## Windows setup

1. Open `chrome://extensions` and enable Developer mode.
2. Select **Load unpacked** and choose `C:\Work\Contexa\desktop\chrome-extension`.
   After updating the extension, select **Reload** here and reload the meeting tab so the updated mute-state detector runs.
3. Copy the extension ID displayed by Chrome.
4. From PowerShell at `C:\Work\Contexa`, run:

   ```powershell
   .\desktop\Install-ContexaChromeNativeHost.ps1 -ExtensionId YOUR_32_CHARACTER_EXTENSION_ID
   ```

5. Restart Chrome and Contexa Desktop.
6. Join a supported meeting in Chrome. When Contexa detects it, click the Contexa extension on that exact tab to authorize it for the current Chrome and Contexa session. The extension badge should change to `LIVE`.
7. While Chrome and Contexa remain open, click future meeting invitation links normally—even when they open a new tab. Once the previous meeting has ended, Contexa automatically moves a recognized invitation into the already-authorized tab, closes the duplicate tab and starts capture when the new meeting is detected. No URL copying or extension click is required for those sequential meetings.
8. Up to eight tabs can be explicitly authorized. Click the extension on an authorized tab to revoke it. Ending a Contexa meeting closes its audio gate but keeps the tab authorization available for the next invitation.

The native host is compiled from `desktop/native-host/ContexaNativeHost.cs` by the install script and registered for the current Windows user. To remove that registration, run `desktop/Uninstall-ContexaChromeNativeHost.ps1`.

## Current scope and limitations

- The first increment targets Chrome on Windows, for Google Meet, Zoom web, Microsoft Teams web, and Webex web.
- Chrome requires a user gesture for the first tab authorization. A fresh arbitrary tab cannot be silently captured.
- After the first authorization, recognized invitation links opened in new tabs are adopted into the already-authorized tab when it is idle and the previous meeting has reached a terminal stop. The active meeting is never navigated away to make room for a second meeting.
- Authorization is scoped to one tab and its original Chrome browser window. Moving that tab to another Chrome window requires authorizing it again.
- The same authorized tab is reused across sequential meetings and page navigations during the current Chrome and Contexa session. Restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. Audio is forwarded only when the tab is attached to a matching active Contexa session.
- Initial authorization checks provider and browser PID; Google Meet is bound by its call code, while other providers compare normalized titles. For Teams, an explicit click on the active Teams tab can authorize that exact tab when browser-generated titles or routes differ. Later attachments use the stored tab/window binding and provider checks rather than relying on changing titles.
- Other Chromium browsers and Firefox are not wired to this extension yet; their process audio is disabled rather than broadly captured.
- Native Zoom, Teams, and Webex still use the existing process-loopback path where available. Their isolated-audio alternatives are not part of this increment.
- Native process loopback uses `loopback-capture`'s documented 48 kHz, stereo, signed 16-bit PCM format. Its application/process-tree scope is not equivalent to an isolated meeting-call stream.
- Desktop status reports whether recent non-silent signal was observed on the meeting and microphone channels. A quiet channel is not treated as proof that a participant is muted.
- The microphone channel is forwarded only while the meeting application's mute control is positively identified as unmuted. A verified muted state immediately clears queued microphone samples; unknown, stale, conflicting or unavailable state blocks that channel. Meeting audio on the separate channel continues.
- Chrome's extension checks visible button labels across matching provider frames and open shadow roots to identify the microphone mute state. It combines frame evidence and requires stable, consistent unmuted evidence before forwarding the microphone. Only `muted`, `unmuted` or `unknown` and aggregate control counts are reported to the authorized desktop session. Native Zoom, Teams and Webex use all accessible descendants in the meeting window's Windows UI Automation tree. No page text, button history or audio samples are sent or stored to determine mute state.
- Mute state has a short freshness lease. If its signal stops updating, Contexa blocks microphone forwarding until it is verified unmuted again. The desktop status card shows whether microphone forwarding is enabled, blocked by mute, or blocked because state is unverified.
- Webex desktop may recreate its top-level window during a call. Contexa allows a one-minute verified-window absence by default before ending that call identity; `CONTEXA_WEBEX_WINDOW_ABSENCE_SECONDS` can raise this grace, with a 20-second minimum.
- The remote tab channel is a mixed meeting output. Speaker separation and diarization are Phase 4 work.
- Windows hardware/device routing can affect whether Chrome's tab stream itself contains the expected remote audio. Verify the `app_rms` / `appActiveFrames` diagnostics and compare with a known audible remote speaker before claiming that path is validated.

## Validation checklist

- The extension refuses unsupported domains and plain HTTP pages.
- A tab from a different browser PID is rejected.
- A different provider or nonmatching title is rejected.
- No Chrome process loopback starts when the Chrome meeting is detected.
- The extension connects and the bridge accepts only the matched meeting tab.
- PCM arrives in channel 0, microphone PCM in channel 1, and the existing mixer remains paced.
- Normal Chrome tab playback remains audible during capture.
- Revoking the extension authorization stops that tab's stream without ending the Contexa meeting session.
- Ending the Contexa meeting closes its audio forwarding gate. A subsequent recognized meeting link opened in a new tab is automatically routed into the authorized tab, without copying the URL or clicking the extension again.
- Audio frames are not delivered to the desktop while no matching meeting session is active.
- Meeting mute blocks and clears the microphone channel; unmute resumes it only after a fresh verified unmuted state arrives.
- Unknown, stale, conflicting or inaccessible meeting mute state blocks the microphone channel rather than assuming it is unmuted.
- Desktop status shows meeting-side and microphone signal separately and reports whether microphone forwarding is enabled or blocked.
- Closing Chrome or the meeting tab disconnects the bridge and leaves the microphone/session cleanup safe.

## Live-call validation required before release

Automated tests cannot prove that a particular Windows audio route contains the expected call audio. Before calling Phase 3 release-ready, run one real call per supported provider using a second consenting participant:

1. Start Contexa Desktop and enable Auto Capture. For a Chrome meeting, authorize the detected tab with the Contexa extension.
2. Ask the other participant to speak while your microphone is silent. Confirm **Meeting audio: signal detected** and check that the resulting transcript is on the meeting channel.
3. Keep the other participant silent and speak locally. Confirm **Microphone: signal detected** and check that the transcript is on the microphone channel.
4. Toggle the meeting application's microphone mute and unmute controls. Verify the UI says **blocked (meeting muted)** and the microphone transcript channel stops; after unmuting, verify it says **enabled (verified unmuted)** and microphone transcription resumes. When it says **blocked (mute state unverified)**, no microphone audio should be sent.
5. Repeat for Chrome-hosted Google Meet, Zoom, Teams, and Webex, then for the installed native Zoom, Teams, and Webex clients where available. Confirm that each app exposes a detectable accessible mute label; if not, microphone capture must remain blocked. Native clients use process-tree loopback, so verify that unrelated system audio is not present and note any app sounds included in the meeting channel.
6. Confirm the Chrome extension badge and tab playback remain correct, then stop the meeting and verify both capture indicators return to inactive.

Only report the signal states, provider/client type, and whether microphone audio stopped on mute and resumed on unmute. Do not share participant audio or private transcript text. Phase 3 is not release-validated until these live-call checks pass; if a client does not expose a verified mute signal, Contexa safely blocks its microphone channel and that provider's mute automation remains unsupported.
