# Contexa Desktop

This folder contains the Electron main process and Windows setup script for the Contexa desktop application. The React UI runs **inside the Electron window**, not in an external browser.

## Launch

From the repository root, run `Start-Contexa.ps1`. The setup checks local prerequisites, installs missing dependencies, builds the React UI, verifies Electron's Windows binary, creates a `Contexa` desktop shortcut when possible, and launches the desktop window. After setup, open Contexa from the shortcut or `Open-Contexa.vbs`.

The window can be hidden to the system tray by closing it. Use the in-window Auto Capture control or tray menu to pause/resume capture; the tray can also reopen Contexa or quit completely. Running `Start-Contexa.ps1` while Contexa is already open brings the existing instance forward and retries local service startup. The shortcut launcher intentionally hides its console; Auto Capture remains off unless the user opts in through the consent prompt.

## Desktop UI architecture

By default Electron serves `frontend/dist/` on `127.0.0.1:4173` from a loopback-only server in the main process and loads it in a `BrowserWindow`. `?desktop=1` lets the React UI adapt its guidance for desktop operation. Set `CONTEXA_DEV_UI=true` only when intentionally loading the Vite development server inside Electron.

## Audio

While consented Auto Capture is enabled, the desktop app detects supported meeting windows and captures the local microphone on its own channel. For Chrome meetings, browser-wide process loopback is deliberately disabled: the user explicitly authorizes a detected meeting tab with the Contexa toolbar extension. Authorization lasts only for the current Chrome and Contexa session; restarting either app, closing the tab, or moving it to another Chrome window requires authorization again. While both apps remain open, later supported meeting invitation links opened in new tabs are moved into the already-authorized tab after the preceding meeting ends, so sequential meetings do not require URL copying or another extension click (up to eight tabs can be separately authorized). The extension keeps normal tab playback audible, but it forwards mono 48 kHz PCM only while the desktop has attached that exact tab to a matching active meeting session. Meeting end pauses forwarding without revoking the tab, so the next meeting in that tab attaches automatically. The desktop mixes that tab stream into channel 0 and the microphone into channel 1 before streaming to FastAPI/Deepgram. Until tab audio connects, the sidebar reports that only microphone audio is available; Chrome tab capture is never silently replaced by browser-wide process loopback. Other browser processes are also excluded from process-loopback in this first Phase 3 increment; until their tab-specific integrations exist, those sessions remain microphone-only. Native meeting apps still use the current process-loopback path; their isolated audio integrations remain future work. Teams and Webex desktop retain the existing verified mute-state gate. **Zoom Workplace Desktop is an explicit exception:** its current Windows UI Automation integration cannot reliably identify the local mute control, so Contexa does not poll or display a Zoom Desktop mute state. The local microphone is captured continuously for the lifetime of the active Contexa Zoom Desktop session, even when Zoom itself shows the participant as muted. This can include the user's voice and nearby room sounds; users must pause/end Contexa capture to stop that channel. Zoom Web is not affected and continues to use extension-based mute detection. Raw audio is not saved. Remote participants remain mixed together within the meeting-audio channel, and speaker diarization is approximate.

Stable external call IDs (such as a Google Meet code visible in the title) use the database-backed `POST /api/meetings/auto` endpoint and a partial unique index. Process IDs alone are not treated as meeting identities. Generic native titles still have a best-effort continuity fallback; see `docs/session-lifecycle.md`.

## Prerequisites

- Windows 10/11
- Python 3.11+
- Node.js/npm
- Docker Desktop / Docker Compose for local PostgreSQL
- Repository-root `.env` with database and provider credentials

The desktop app runs `alembic upgrade head` when it starts its local services (additive migrations only). Back up important data before upgrading; `backend/run_migrations.ps1` can be used to check or apply migrations manually.
