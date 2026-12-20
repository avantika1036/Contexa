export {};

declare global {
  type ContexaDesktopAudioDiagnostics = {
    forwardedFrames: number;
    suppressedSilentFrames: number;
    meetingActiveFrames: number;
    microphoneActiveFrames: number;
    microphoneBacklogMs: number;
    microphoneDroppedMs: number;
    meetingDroppedMs: number;
    microphonePrivacySuppressedMs?: number;
  };

  type ContexaDesktopStatus = {
    isDesktop: boolean;
    autoCaptureEnabled: boolean;
    captureActive: boolean;
    meetingTitle: string | null;
    captureMode: 'browser_tab' | 'process_loopback' | null;
    tabAudioStatus: 'waiting_for_authorization' | 'bridge_unavailable' | 'unsupported_browser' | 'connected' | 'authorized_waiting' | 'disconnected' | 'stopped' | null;
    tabAudioTitle: string | null;
    meetingAudioSignal: 'active' | 'quiet' | 'not_detected';
    microphoneSignal: 'active' | 'quiet' | 'not_detected';
    meetingAppMuteState: 'muted' | 'unmuted' | 'unknown' | 'not_tracked' | null;
    lastCaptureError: string | null;
    audioDiagnostics?: ContexaDesktopAudioDiagnostics | null;
  };

  interface Window {
    contexaDesktop?: {
      getStatus: () => Promise<ContexaDesktopStatus>;
      enableAutoCapture: () => Promise<{
        ok: boolean;
        message: string;
        status: ContexaDesktopStatus;
      }>;
      pauseAutoCapture: () => Promise<{
        ok: boolean;
        message: string;
        status: ContexaDesktopStatus;
      }>;
      endAutoCapturedMeeting: (meetingId: string) => Promise<{
        ok: boolean;
        stopped?: boolean;
        message: string;
        status: ContexaDesktopStatus;
      }>;
      onTranscript: (callback: (payload: unknown) => void) => () => void;
      onMeetingMicState: (callback: (state: 'muted' | 'unmuted' | 'unknown' | null) => void) => () => void;
    };
  }
}
