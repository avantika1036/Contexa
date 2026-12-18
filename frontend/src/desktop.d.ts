export {};

declare global {
  interface Window {
    contexaDesktop?: {
      getStatus: () => Promise<{
        isDesktop: boolean;
        autoCaptureEnabled: boolean;
        captureActive: boolean;
        meetingTitle: string | null;
        captureMode: 'browser_tab' | 'process_loopback' | null;
        tabAudioStatus: 'waiting_for_authorization' | 'bridge_unavailable' | 'unsupported_browser' | 'connected' | 'authorized_waiting' | 'disconnected' | 'stopped' | null;
        tabAudioTitle: string | null;
        lastCaptureError: string | null;
      }>;
      enableAutoCapture: () => Promise<{
        ok: boolean;
        message: string;
        status: {
          isDesktop: boolean;
          autoCaptureEnabled: boolean;
          captureActive: boolean;
          meetingTitle: string | null;
          captureMode: 'browser_tab' | 'process_loopback' | null;
          tabAudioStatus: 'waiting_for_authorization' | 'bridge_unavailable' | 'unsupported_browser' | 'connected' | 'authorized_waiting' | 'disconnected' | 'stopped' | null;
          tabAudioTitle: string | null;
          lastCaptureError: string | null;
        };
      }>;
      pauseAutoCapture: () => Promise<{
        ok: boolean;
        message: string;
        status: {
          isDesktop: boolean;
          autoCaptureEnabled: boolean;
          captureActive: boolean;
          meetingTitle: string | null;
          captureMode: 'browser_tab' | 'process_loopback' | null;
          tabAudioStatus: 'waiting_for_authorization' | 'bridge_unavailable' | 'unsupported_browser' | 'connected' | 'authorized_waiting' | 'disconnected' | 'stopped' | null;
          tabAudioTitle: string | null;
          lastCaptureError: string | null;
        };
      }>;
      endAutoCapturedMeeting: (meetingId: string) => Promise<{
        ok: boolean;
        stopped?: boolean;
        message: string;
        status: {
          isDesktop: boolean;
          autoCaptureEnabled: boolean;
          captureActive: boolean;
          meetingTitle: string | null;
          captureMode: 'browser_tab' | 'process_loopback' | null;
          tabAudioStatus: 'waiting_for_authorization' | 'bridge_unavailable' | 'unsupported_browser' | 'connected' | 'authorized_waiting' | 'disconnected' | 'stopped' | null;
          tabAudioTitle: string | null;
          lastCaptureError: string | null;
        };
      }>;
      onTranscript: (callback: (payload: unknown) => void) => () => void;
    };
  }
}
