# Phase 2.5 — Meeting-platform detection validation

## Scope

This phase validates Contexa's meeting-provider detection on the supported Windows desktop build. It covers Google Meet, Zoom, Microsoft Teams, and Cisco Webex, including browser-based and native-client window evidence where an adapter exists.

This is **not** validation of macOS or Linux support. The current desktop runtime is Windows 10/11-only and relies on the Windows window enumerator and PowerShell helpers.

## Automated fixture coverage

`desktop/test/provider-adapters.test.mjs` verifies:

- Provider-specific browser and native-client window-title fixtures.
- Rejection of ordinary app/browser surfaces and unrelated processes.
- Explicit meeting-ID extraction rather than guessing from arbitrary numbers.
- Shared provider-neutral observation fields and confidence/evidence.
- Joining, left, and ended lifecycle classification.
- Webex desktop's additional verified-host and UI Automation evidence requirements.
- All four browser meeting providers across Chrome, Edge, Firefox, Brave, Opera, Opera GX, and Vivaldi process families.

Fixture tests validate adapter logic; they do not prove a provider's live application currently exposes those exact process names or window titles on a particular machine. Google Meet titles without a call code are deliberately not treated as meeting surfaces unless the title explicitly indicates a waiting/joining state. This prevents an unjoined Meet home page from competing with another call inside the same browser process.

## Live Windows validation matrix

Run one provider at a time. Keep other meeting applications closed so the evidence is attributable. For each available provider, test browser and native-client variants separately where applicable.

| Provider | Browser test | Native-client test | Key identity/evidence |
|---|---|---|---|
| Google Meet | Chrome or Edge; Firefox/Brave/Opera/Vivaldi if installed | Not applicable | A call-code title should become `meet:<code>`; ordinary landing/page titles are ignored; explicit waiting-room copy may be observed as `joining` |
| Zoom | Join through `zoom.us` in a supported browser | Zoom Workplace desktop | Meeting surface must be distinguished from Home, Chat, Calendar, and Settings |
| Microsoft Teams | Join through `teams.microsoft.com` | New Teams desktop | Validate `ms-teams` / module-host observations and meeting-specific titles |
| Cisco Webex | Join through Webex in a supported browser | Webex desktop | Native desktop requires verified hosted process metadata and meeting-only UI Automation controls |

For each browser/native variant, capture these checkpoints:

1. **Idle:** open the provider app or home page without joining. Contexa should not start a meeting capture.
2. **Join:** enter a waiting room or pre-join surface. Detection may report a `joining` candidate, but it must not misrepresent that state as a confirmed live call.
3. **Active:** join the call. Contexa should report the correct provider and start one capture for the meeting.
4. **Focus/background:** switch to another app and return. The same call must retain its session identity; focus changes alone must not create a second meeting.
5. **Leave/end:** leave the call using the provider's own UI. Contexa should observe `left`/`ended` evidence where the provider exposes it, then stop or suspend capture according to the lifecycle policy.
6. **Rejoin/reopen:** when the same durable call identity is exposed again, Contexa should resume the existing session rather than create a duplicate.

## Log evidence to retain

Keep the complete startup-to-shutdown log for each variant. The relevant lines include:

- `[Meeting lifecycle] discovered` / `returned` / `temporarily_missing` / `missing_expired`.
- `[Meeting detector] supported meeting windows`.
- `Automatic meeting capture started` and `Automatic meeting capture stopped`.
- Backend session reuse/resume messages, when emitted.

Do not edit or redact the log's process IDs, HWNDs, identity keys, state transitions, or session-reuse lines before sharing it for diagnosis. Avoid sharing credentials, meeting links, participant names, or transcript content; remove those if they appear in a log.

## Pass criteria

A provider variant passes only when its live log demonstrates correct positive detection, idle false-positive rejection, lifecycle transitions, and session continuity. A passing Node fixture suite alone is not a live-provider pass. Record unavailable providers as **not tested**, not passed.

## Webex browser pre-join continuity

The Webex browser adapter uses a PID/HWND-scoped identity when the page title does not expose an explicit meeting ID. This keeps title variants such as `Get ready to join` and `In meeting` attached to one lifecycle entry for the same top-level browser window.

A Webex browser `joining` observation remains visible to the lifecycle registry but is not eligible to start audio capture. Capture starts only after the browser window exposes its in-meeting surface. When the same window later reports explicit `left`/`ended` evidence and a new call begins, the lifecycle epoch produces a distinct `webex:window:<pid>:<hwnd>-callN` session identity.

Separate Webex top-level browser windows remain independent. If two such windows in the same browser process are detected, process-level capture remains fail-closed because it cannot isolate their audio. The current window-title detector cannot distinguish multiple Webex tabs inside one top-level browser window; meeting-tab isolation remains a Phase 3 requirement.

### Webex browser live retest

1. Open a Webex link and stop on `Get ready to join`. Expected: a `joining` observation, with **no** `Automatic meeting capture started` line.
2. Join the meeting. Expected: the same `webex:window:<pid>:<hwnd>` identity changes to `candidate`/`active`, followed by exactly one session and capture start.
3. Leave using Webex's own Leave control. Expected: a terminal observation and capture stop.
4. Start another Webex call in the same browser window. Expected: a new `...-call2` identity and a new session only after entering the call.
5. Open two independent Webex meetings in separate top-level browser windows in the same PID. Expected: capture is paused by the existing ambiguity safeguard.

A passing automated regression suite does not replace this live Windows retest.

### Webex browser repeat-call validation

When the user ends a Webex browser session from the Contexa workspace, the same in-meeting title must remain suppressed. A fresh `joining` / pre-join observation in that same browser window advances the Webex lifecycle epoch and clears only the previous call's restart block. Capture starts only after a subsequent in-meeting (`candidate` or active) observation. A same-title active surface by itself is not sufficient evidence of a new call.
