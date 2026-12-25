import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import "./App.css";

type TabId = "ask" | "transcript" | "catchup" | "lost" | "topic" | "decisions" | "memory";
type ThemePreference = "system" | "light" | "dark";
type ConnectionStatus = "connecting" | "connected" | "disconnected";
type AudioSource = "tab" | "desktop" | "microphone" | "desktop_auto" | "web_auto";
type MeetingStatus = "active" | "ended";

type Meeting = {
  id: string;
  title: string;
  status: MeetingStatus;
  audio_source: AudioSource | null;
  created_at: string;
  ended_at: string | null;
};

type TranscriptWord = {
  word: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  confidence?: number;
  speaker?: number;
  provider_speaker_id?: number;
  timing_valid?: boolean;
  language?: string;
};

type TranscriptSegment = {
  id: string;
  meeting_id: string;
  text: string;
  start_seconds: number;
  end_seconds: number;
  speaker_id: number | null;
  audio_channel?: number | null;
  confidence: number | null;
  words: TranscriptWord[] | null;
  quality_flags?: string[];
  quality_details?: Record<string, string | number | null>;
  created_at?: string;
  is_final: boolean;
};

type MemoryItemType =
  | "topic"
  | "fact"
  | "proposal"
  | "argument"
  | "question"
  | "open_question"
  | "decision"
  | "action_item"
  | "event"
  | "person"
  | "entity";

type MemoryLifecycleEvent = {
  field: string;
  from: string | null;
  to: string | null;
  recorded_at: string;
  evidence_quote: string;
  evidence_segment_ids: string[];
  speaker_id: number | null;
  audio_channel: number | null;
  start_seconds: number;
  end_seconds: number;
  confidence: number;
};

type MemoryItem = {
  id: string;
  meeting_id: string;
  item_type: MemoryItemType;
  title: string;
  content: string;
  status: string;
  decision_state: "proposed" | "discussing" | "tentative" | "decided" | null;
  owner: string | null;
  due_date_text?: string | null;
  stance?: "supporting" | "opposing" | "neutral" | null;
  speaker_id: number | null;
  evidence_segment_ids?: string[];
  audio_channel?: number | null;
  evidence_quote: string;
  source_segment_ids: string[];
  related_entities: string[];
  related_item_titles?: string[];
  lifecycle_history?: MemoryLifecycleEvent[];
  start_seconds: number;
  end_seconds: number;
  confidence: number;
  source: string;
  model_name: string | null;
  created_at: string;
  updated_at: string;
};

type DesktopAudioDiagnostics = {
  forwardedFrames: number;
  suppressedSilentFrames: number;
  meetingActiveFrames: number;
  microphoneActiveFrames: number;
  microphoneBacklogMs: number;
  microphoneDroppedMs: number;
  meetingDroppedMs: number;
  microphonePrivacySuppressedMs?: number;
};

type TranscriptionDiagnostics = {
  provider?: string;
  result_latency_ms: number;
  audio_chunks_received: number;
  audio_bytes_received: number;
  audio_channels: number;
  raw_pcm: boolean;
  stream_audio_seconds: number;
  vad_gap_count: number;
  vad_gap_ms: number;
  last_audio_age_ms: number | null;
  audio_chunks_missing?: number;
  audio_missing_ms?: number;
  audio_sequence_anomalies?: number;
  provider_send_failures?: number;
  microphone_queue_dropped_ms?: number;
  meeting_queue_dropped_ms?: number;
  microphone_privacy_suppressed_ms?: number;
  source_counter_anomalies?: number;
  result_kind: "interim" | "final";
  word_count: number;
  speaker_count: number;
  audio_channel: number | null;
  timestamp_valid_words?: number;
  timestamp_invalid_words?: number;
  timestamp_non_monotonic_words?: number;
  possible_cross_channel_echoes?: number;
};

type DesktopStatus = {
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
  audioDiagnostics?: DesktopAudioDiagnostics | null;
};

type ServerMessage = {
  type?: string;
  meeting_id?: string;
  title?: string;
  message?: string;
  message_type?: string;
  byte_length?: number;
  audio_chunks_missing?: number;
  audio_missing_ms?: number;
  transcription_status?: string;
  code?: string;
  provider?: string;
  model?: string;
  segment?: TranscriptSegment;
  is_final?: boolean;
  speech_final?: boolean;
  items?: MemoryItem[];
  item_count?: number;
  processed_segments?: number;
  configured?: boolean;
  schema_ready?: boolean;
  provider_configured?: boolean;
  automatic_extraction?: boolean;
  diagnostics?: TranscriptionDiagnostics;
};

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const WS_BASE = (import.meta.env.VITE_WS_BASE_URL || "").replace(/\/$/, "");
const isDesktopApp = new URLSearchParams(window.location.search).get("desktop") === "1";
const MEETINGS_PAGE_SIZE = 50;
const MEETINGS_PREFETCH_LIMIT = 101; // 100 cached rows plus one sentinel to detect an exact 100-meeting end.
const CATCH_UP_PROMPT = "Catch me up on the last five minutes of this meeting as a chronological briefing. Explain what the group discussed, what changed or was proposed, which decisions were reached, action items with explicit owners/deadlines, and unresolved questions. Focus on the missed interval rather than explaining one topic in depth.";
const LOST_CONTEXT_PROMPT = "I'm joining the discussion now and I'm lost. Identify the latest/current topic and explain the specific issue being worked through. Give me the minimum earlier context needed to understand why this topic came up, connect relevant earlier decisions or proposals, explain meeting-specific terms plainly, and finish with the question or decision currently pending. Do not give me a generic chronological recap of the last few minutes or the whole meeting.";

const tabs: { id: TabId; label: string }[] = [
  { id: "ask", label: "Ask Contexa" },
  { id: "transcript", label: "Transcript" },
  { id: "catchup", label: "Catch me up" },
  { id: "lost", label: "I'm lost" },
  { id: "topic", label: "Current topic" },
  { id: "decisions", label: "Key decisions" },
  { id: "memory", label: "Memory" },
];


// Hide internal transcript identifiers and old quote/ID asides in saved answers.
function stripInternalTranscriptIds(value: string): string {
  const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
  return value
    .replace(new RegExp("\\s*\\([^)]*" + uuid.source + "[^)]*\\)", "gi"), "")
    .replace(new RegExp("\\s*\\[?" + uuid.source + "\\]?", "gi"), "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .trim();
}

function formatTranscriptTime(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(safeSeconds / 60);
  const remainingSeconds = safeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
}

function formatMeetingDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

async function responseError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: string };
    return body.detail || `Request failed (${response.status}).`;
  } catch {
    return `Request failed (${response.status}).`;
  }
}

type ChatEvidence = { segment_id: string; start_seconds: number; quote: string };
type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  broaderContext?: string | null;
  researchSummary?: string | null;
  externalSources?: { title: string; url: string; snippet: string }[];
  evidence?: ChatEvidence[];
  scope?: "meeting" | "broader" | "research";
  intent?: "question" | "catch_up" | "lost";
  retrievalMode?: string;
  error?: boolean;
};

type ContextOverview = {
  meeting_id: string;
  duration_seconds: number;
  current_topic: MemoryItem | null;
  recent_decisions: MemoryItem[];
  active_action_items: MemoryItem[];
  unresolved_questions: MemoryItem[];
};

type OverviewListCardProps = {
  title: string;
  count: number;
  items: MemoryItem[];
  emptyText: string;
  onViewAll: () => void;
  onOpenEvidence: (item: MemoryItem) => void;
  wide?: boolean;
  tone?: "decision" | "action";
};

function OverviewListCard({ title, count, items, emptyText, onViewAll, onOpenEvidence, wide = false, tone }: OverviewListCardProps) {
  const toneClass = tone ? `overview-list-card--${tone}` : "";
  return (
    <section className={`overview-card overview-list-card ${wide ? "overview-card-wide" : ""} ${toneClass}`}>
      <div className="overview-card-heading">
        <div><h3>{title}</h3><span className="overview-count">{count}</span></div>
        <button type="button" className="text-action" onClick={onViewAll}>View all <span>→</span></button>
      </div>
      {items.length > 0 ? (
        <div className="overview-mini-list">
          {items.slice(0, 2).map((item) => (
            <button type="button" className="overview-mini-item" key={item.id} onClick={() => onOpenEvidence(item)} title="Open supporting transcript">
              <span className="overview-mini-title">{item.title}</span>
              <span className="overview-mini-meta">{formatTranscriptTime(item.start_seconds)} <span aria-hidden="true">↗</span></span>
            </button>
          ))}
        </div>
      ) : <p className="overview-no-data">{emptyText}</p>}
    </section>
  );
}

function getInitialThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem("contexa-theme-preference");
    return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
  } catch {
    return "system";
  }
}

function ThemeModeSelect({ value, onChange }: { value: ThemePreference; onChange: (value: ThemePreference) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const options: { value: ThemePreference; label: string; description: string }[] = [
    { value: "system", label: "System", description: "Follow Windows appearance" },
    { value: "light", label: "Light", description: "Soft, bright workspace" },
    { value: "dark", label: "Dark", description: "Slate-blue workspace" },
  ];
  const selected = options.find((option) => option.value === value) ?? { value: "system" as ThemePreference, label: "System", description: "Follow Windows appearance" };

  useEffect(() => {
    if (!open) return;
    const selectedOption = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]');
    selectedOption?.focus({ preventScroll: true });

    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const menu = menuRef.current;
      if (!menu) return;
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
      if (!items.length) return;
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      const nextIndex = event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (currentIndex + 1 + items.length) % items.length
            : (currentIndex - 1 + items.length) % items.length;
      event.preventDefault();
      items[nextIndex].focus();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const chooseTheme = (next: ThemePreference) => {
    onChange(next);
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  };

  return (
    <div className={`theme-picker${open ? " is-open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="theme-trigger"
        aria-label={`Color theme: ${selected.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span aria-hidden="true" className="theme-picker-icon">◐</span>
        <span className="theme-picker-label">{selected.label}</span>
        <svg className="theme-picker-chevron" aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
          <path d="m3.5 6 4.5 4 4.5-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="theme-menu" role="menu" aria-label="Choose appearance" ref={menuRef}>
          <span className="theme-menu-caption">APPEARANCE</span>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={value === option.value}
              className={`theme-menu-option${value === option.value ? " is-selected" : ""}`}
              onClick={() => chooseTheme(option.value)}
            >
              <span className="theme-menu-option-copy">
                <strong>{option.label}</strong>
                <small>{option.description}</small>
              </span>
              <span className="theme-menu-check" aria-hidden="true">{value === option.value ? "✓" : ""}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function WelcomeScreen({ themePreference, onThemeChange, onStart }: {
  themePreference: ThemePreference;
  onThemeChange: (value: ThemePreference) => void;
  onStart: () => void;
}) {
  return (
    <main className="welcome-screen">
      <div className="welcome-background-orb welcome-background-orb-one" aria-hidden="true" />
      <div className="welcome-background-orb welcome-background-orb-two" aria-hidden="true" />
      <header className="welcome-topbar">
        <div className="welcome-brand">
          <img src="/contexa-logo.png" alt="" />
          <span>Contexa</span>
        </div>
        <ThemeModeSelect value={themePreference} onChange={onThemeChange} />
      </header>
      <section className="welcome-content" aria-labelledby="welcome-title">
        <div className="welcome-mark-stage" aria-hidden="true">
          <span className="welcome-orbit welcome-orbit-one" />
          <span className="welcome-orbit welcome-orbit-two" />
          <span className="welcome-orbit welcome-orbit-three" />
          <img className="welcome-hero-logo" src="/contexa-logo.png" alt="" />
          <span className="welcome-spark welcome-spark-one" />
          <span className="welcome-spark welcome-spark-two" />
        </div>
        <p className="welcome-eyebrow"><span /> REAL-TIME MEETING CONTEXT COPILOT</p>
        <h1 id="welcome-title">Never lose<br /><span>the thread.</span></h1>
        <p className="welcome-description">Stay with the conversation. Recover what you missed, understand why decisions were made, and keep every important detail in context.</p>
        <button className="welcome-start-button" type="button" onClick={onStart}>
          <span>Start Contexa</span>
          <span className="welcome-start-arrow" aria-hidden="true">→</span>
          <span className="welcome-button-glow" aria-hidden="true" />
        </button>
        <p className="welcome-footnote">Your meetings, connected by context.</p>
      </section>
      <footer className="welcome-footer">
        <span><span className="welcome-footer-dot" /> BUILT FOR THE WAY TEAMS THINK</span>
        <span>Understand · Remember · Recover</span>
      </footer>
    </main>
  );
}

function App() {
  const [themePreference, setThemePreference] = useState<ThemePreference>(getInitialThemePreference);
  const [showWelcome, setShowWelcome] = useState(true);
  const [activeTab, setActiveTab] = useState<TabId>("ask");
  const [connection, setConnection] = useState<ConnectionStatus>("disconnected");
  const [backendHealth, setBackendHealth] = useState<"checking" | "online" | "offline">("checking");
  const [connectionMessage, setConnectionMessage] = useState(
    "Create or select an active meeting to connect.",
  );
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [meetingTotalCount, setMeetingTotalCount] = useState<number | null>(null);
  const [loadingOlderMeetings, setLoadingOlderMeetings] = useState(false);
  const [deletingMeetingId, setDeletingMeetingId] = useState<string | null>(null);
  const meetingsRef = useRef<Meeting[]>([]);
  const loadingOlderMeetingsRef = useRef(false);
  const meetingHistoryNextOffsetRef = useRef(0);
  // Up to the first 100 validated history rows are cached so an older local API
  // that ignores offset can still serve the second 50-row page.
  const meetingHistoryPrefetchRef = useRef<Meeting[]>([]);
  const meetingHistoryPrefetchTotalRef = useRef<number | null>(null);
  const meetingHistoryPrefetchAtRef = useRef(0);
  const meetingMutationRevisionRef = useRef(0);
  const meetingRefreshSequenceRef = useRef(0);
  const countEndpointUnavailableRef = useRef(false);
  const lastCountFallbackRevisionRef = useRef(-1);
  const lastCountFallbackAtRef = useRef(0);
  const [meetingTotalCountIsLowerBound, setMeetingTotalCountIsLowerBound] = useState(false);
  const [meetingHistoryPaginationUnavailable, setMeetingHistoryPaginationUnavailable] = useState(false);
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
  // Automatic capture may follow a newly detected meeting until the user explicitly
  // chooses a history item. After that, background polling must not steal selection.
  const userPinnedMeetingSelectionRef = useRef(false);
  const [meetingsLoading, setMeetingsLoading] = useState(true);
  const [newMeetingTitle, setNewMeetingTitle] = useState("");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [transcriptFocus, setTranscriptFocus] = useState<{ segmentId: string; request: number } | null>(null);
  const transcriptFocusRequestRef = useRef(0);
  const [creatingMeeting, setCreatingMeeting] = useState(false);
  const [sessionMessage, setSessionMessage] = useState("");

  const [audioSource, setAudioSource] = useState<AudioSource>("tab");
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [captureActive, setCaptureActive] = useState(false);
  const [captureStarting, setCaptureStarting] = useState(false);
  const [captureMessage, setCaptureMessage] = useState(
    "Audio capture has not started.",
  );
  const [audioChunksSent, setAudioChunksSent] = useState(0);
  const [audioChunksAcknowledged, setAudioChunksAcknowledged] = useState(0);
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptSegment[]>([]);
  const [interimTranscript, setInterimTranscript] = useState<TranscriptSegment | null>(null);
  const [transcriptionConfigured, setTranscriptionConfigured] = useState<boolean | null>(null);
  const [transcriptionProvider, setTranscriptionProvider] = useState("deepgram");
  const [transcriptionDiagnosticsState, setTranscriptionDiagnosticsState] = useState<{ meetingId: string; diagnostics: TranscriptionDiagnostics } | null>(null);
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [memoryConfigured, setMemoryConfigured] = useState<boolean | null>(null);
  const [extractingMemory, setExtractingMemory] = useState(false);
  const [memoryMessage, setMemoryMessage] = useState("");
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatMeetingId, setChatMeetingId] = useState<string | null>(null);
  const [chatQuestion, setChatQuestion] = useState("");
  const [chatScope, setChatScope] = useState<"meeting" | "broader" | "research">("meeting");
  const [chatSending, setChatSending] = useState(false);
  const [chatClearing, setChatClearing] = useState(false);
  const [contextOverviewState, setContextOverviewState] = useState<{ meetingId: string; overview: ContextOverview } | null>(null);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopActionMessage, setDesktopActionMessage] = useState("");

  const socketRef = useRef<WebSocket | null>(null);
  const newMeetingInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunkSequenceRef = useRef(0);
  const lastRecorderTimecodeRef = useRef<number | null>(null);
  const firstChunkTimeoutRef = useRef<number | null>(null);
  const firstAudioChunkReceivedRef = useRef(false);
  const firstTranscriptReceivedRef = useRef(false);
  const firstTranscriptTimeoutRef = useRef<number | null>(null);
  const smallAudioAckCountRef = useRef(0);
  const captureStreamsRef = useRef<MediaStream[]>([]);
  const sendQueueRef = useRef<Promise<void>>(Promise.resolve());
  const stopCapturePromiseRef = useRef<Promise<void> | null>(null);
  const stopCaptureResolverRef = useRef<(() => void) | null>(null);
  const captureFinalizingRef = useRef(false);
  const audioDeliveryFailedRef = useRef(false);
  const captureSourceAtStartRef = useRef<AudioSource>("tab");
  const audioContextRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolvedTheme = themePreference === "system" ? (systemTheme.matches ? "dark" : "light") : themePreference;
      document.documentElement.dataset.theme = resolvedTheme;
      document.documentElement.style.colorScheme = resolvedTheme;
      try { window.localStorage.setItem("contexa-theme-preference", themePreference); } catch { /* Storage may be unavailable in restricted web contexts. */ }
    };
    applyTheme();
    if (themePreference !== "system") return;
    systemTheme.addEventListener("change", applyTheme);
    return () => systemTheme.removeEventListener("change", applyTheme);
  }, [themePreference]);

  const requestTranscriptFocus = (segmentId: string) => {
    transcriptFocusRequestRef.current += 1;
    setTranscriptFocus({ segmentId, request: transcriptFocusRequestRef.current });
    setActiveTab("transcript");
  };

  const selectedMeeting = meetings.find((meeting) => meeting.id === selectedMeetingId) ?? null;
  const transcriptionDiagnostics = transcriptionDiagnosticsState?.meetingId === selectedMeetingId
    ? transcriptionDiagnosticsState.diagnostics
    : null;
  const contextOverview = contextOverviewState?.meetingId === selectedMeetingId
    ? contextOverviewState.overview
    : null;
  const selectedMemoryItems = memoryItems.filter((item) => item.meeting_id === selectedMeetingId);
  const selectedMeetingStatus = selectedMeeting?.status ?? null;
  const effectiveConnection: ConnectionStatus =
    selectedMeetingStatus === "active" ? connection : "disconnected";

  const chatHistoryLoading = Boolean(selectedMeetingId && chatMeetingId !== selectedMeetingId);
  const cachedOlderMeetingCount = Math.max(0, meetingHistoryPrefetchRef.current.length - meetings.length);
  const hasMoreMeetingHistory = cachedOlderMeetingCount > 0 || (!meetingHistoryPaginationUnavailable && (
    meetingTotalCountIsLowerBound
    || (meetingTotalCount !== null
      ? meetings.length < meetingTotalCount
      : meetings.length >= MEETINGS_PAGE_SIZE)
  ));
  const olderMeetingCountLabel = cachedOlderMeetingCount > 0
    ? `${Math.min(MEETINGS_PAGE_SIZE, cachedOlderMeetingCount)}`
    : meetingTotalCountIsLowerBound
      ? `${MEETINGS_PAGE_SIZE}`
      : `${Math.max(0, Math.min(MEETINGS_PAGE_SIZE, (meetingTotalCount ?? meetings.length) - meetings.length))}`;
  const visibleChatMessages = selectedMeetingId && chatMeetingId === selectedMeetingId ? chatMessages : [];
  const latestCatchupAnswer = [...visibleChatMessages].reverse().find(
    (message) => message.role === "assistant" && message.intent === "catch_up" && !message.error,
  ) ?? null;
  const latestLostAnswer = [...visibleChatMessages].reverse().find(
    (message) => message.role === "assistant" && message.intent === "lost" && !message.error,
  ) ?? null;

  useEffect(() => {
    meetingsRef.current = meetings;
  }, [meetings]);

  useEffect(() => {
    if (activeTab === "ask" && chatMeetingId === selectedMeetingId) {
      chatBottomRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    }
  }, [activeTab, chatMessages, chatMeetingId, selectedMeetingId, chatSending]);
  useEffect(() => {
    if (!selectedMeetingId) return;
    const meetingId = selectedMeetingId;
    let cancelled = false;
    fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/chat/history`)
      .then(async (response) => {
        if (!response.ok) throw new Error(await responseError(response));
        return response.json() as Promise<{ messages: Array<Record<string, unknown>> }>;
      })
      .then((payload) => {
        if (cancelled) return;
        const mapped: ChatMessage[] = (payload.messages || []).map((row) => ({
          id: String(row.id), role: row.role === "user" ? "user" : "assistant",
          content: String(row.content || ""), scope: row.scope === "research" || row.scope === "broader" ? row.scope : "meeting",
          intent: row.intent === "catch_up" || row.intent === "lost" ? row.intent : "question",
          broaderContext: typeof row.broader_context === "string" ? row.broader_context : null,
          researchSummary: typeof row.research_summary === "string" ? row.research_summary : null,
          evidence: Array.isArray(row.evidence) ? row.evidence as ChatEvidence[] : [],
          externalSources: Array.isArray(row.external_sources) ? row.external_sources as { title: string; url: string; snippet: string }[] : [],
          retrievalMode: typeof row.retrieval_mode === "string" ? row.retrieval_mode : undefined,
        }));
        setChatMessages(mapped);
        setChatMeetingId(meetingId);
      })
      .catch(() => {
        if (!cancelled) { setChatMessages([]); setChatMeetingId(meetingId); }
      })
    return () => { cancelled = true; };
  }, [selectedMeetingId]);

  useEffect(() => {
    if (!selectedMeetingId) return;
    const meetingId = selectedMeetingId;
    let cancelled = false;
    fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/context/overview`)
      .then(async (response) => {
        if (!response.ok) throw new Error(await responseError(response));
        return response.json() as Promise<ContextOverview>;
      })
      .then((payload) => {
        if (!cancelled) setContextOverviewState({ meetingId, overview: payload });
      })
      .catch(() => {
        if (!cancelled) {
          setContextOverviewState((current) => current?.meetingId === meetingId ? null : current);
        }
      });
    return () => { cancelled = true; };
  }, [selectedMeetingId, memoryItems.length, transcriptSegments.length]);
  useEffect(() => {
    let cancelled = false;
    let firstLoad = true;

    async function loadMeetings() {
      const isFirstLoad = firstLoad;
      const mutationRevision = meetingMutationRevisionRef.current;
      const refreshSequence = ++meetingRefreshSequenceRef.current;
      try {
        const [response, countResponse] = await Promise.all([
          fetch(`${API_BASE}/api/meetings?limit=${MEETINGS_PAGE_SIZE}&offset=0`, { cache: "no-store" }),
          fetch(`${API_BASE}/api/meetings/count`, { cache: "no-store" }),
        ]);
        if (!response.ok) throw new Error(await responseError(response));
        const result = (await response.json()) as Meeting[];
        let refreshedTotalCount: number | null = null;
        let refreshedCountIsLowerBound = false;
        let refreshedPaginationUnavailable: boolean | null = null;

        if (countResponse.ok) {
          try {
            const countPayload = await countResponse.json() as { total?: number };
            if (typeof countPayload.total === "number" && Number.isFinite(countPayload.total)) {
              refreshedTotalCount = Math.max(0, countPayload.total);
              countEndpointUnavailableRef.current = false;
              refreshedPaginationUnavailable = false;
            }
          } catch {
            countEndpointUnavailableRef.current = true;
          }
        } else {
          countEndpointUnavailableRef.current = true;
        }

        // Prefetch up to 101 rows when older history exists. The 101st row is
        // a sentinel: it distinguishes exactly 100 meetings from 100+ when an
        // older API has no count endpoint. The first 101 rows also provide a
        // compatibility cache when a server ignores `offset`.
        const countFallbackDue = lastCountFallbackRevisionRef.current !== mutationRevision
          || Date.now() - lastCountFallbackAtRef.current >= 30_000;
        const existingPrefetch = meetingHistoryPrefetchRef.current;
        const prefetchIsStale = existingPrefetch.length === 0
          || existingPrefetch[0]?.id !== result[0]?.id
          || (refreshedTotalCount !== null && meetingHistoryPrefetchTotalRef.current !== refreshedTotalCount)
          || Date.now() - meetingHistoryPrefetchAtRef.current >= 60_000;
        const shouldPrefetch = (refreshedTotalCount === null && countFallbackDue)
          || ((refreshedTotalCount === null || refreshedTotalCount > MEETINGS_PAGE_SIZE) && prefetchIsStale);

        if (shouldPrefetch) {
          try {
            const prefetchResponse = await fetch(`${API_BASE}/api/meetings?limit=${MEETINGS_PREFETCH_LIMIT}&offset=0`, { cache: "no-store" });
            if (prefetchResponse.ok) {
              const payload = await prefetchResponse.json() as unknown;
              const prefetched = Array.isArray(payload) ? payload as Meeting[] : [];
              const prefixMatches = result.length <= prefetched.length
                && result.every((meeting, index) => meeting.id === prefetched[index]?.id);

              if (prefixMatches) {
                const cacheRows = prefetched.slice(
                  0,
                  refreshedTotalCount === null
                    ? MEETINGS_PREFETCH_LIMIT
                    : Math.min(refreshedTotalCount, MEETINGS_PREFETCH_LIMIT),
                );
                meetingHistoryPrefetchRef.current = cacheRows;
                meetingHistoryPrefetchTotalRef.current = refreshedTotalCount ?? cacheRows.length;
                meetingHistoryPrefetchAtRef.current = Date.now();

                if (refreshedTotalCount === null) {
                  refreshedTotalCount = cacheRows.length;
                  refreshedCountIsLowerBound = cacheRows.length === MEETINGS_PREFETCH_LIMIT;
                }

                const knownTotal = refreshedTotalCount;
                const mayHaveMore = countEndpointUnavailableRef.current
                  ? cacheRows.length === MEETINGS_PREFETCH_LIMIT
                  : knownTotal !== null && knownTotal > cacheRows.length;
                if (mayHaveMore && cacheRows.length > 0) {
                  const probeResponse = await fetch(
                    `${API_BASE}/api/meetings?limit=1&offset=${cacheRows.length}`,
                    { cache: "no-store" },
                  );
                  if (probeResponse.ok) {
                    const probePayload = await probeResponse.json() as unknown;
                    const probe = Array.isArray(probePayload) ? probePayload as Meeting[] : [];
                    const cachedIds = new Set(cacheRows.map((meeting) => meeting.id));
                    const hasNewId = probe.some(
                      (meeting) => typeof meeting?.id === "string" && !cachedIds.has(meeting.id),
                    );
                    if (probe.length === 0) {
                      // The prefetch boundary is the actual end of history.
                      refreshedTotalCount = cacheRows.length;
                      refreshedCountIsLowerBound = false;
                      refreshedPaginationUnavailable = false;
                    } else if (hasNewId) {
                      // Offset is honoured. The exact count, when available, remains authoritative.
                      if (countEndpointUnavailableRef.current) refreshedCountIsLowerBound = true;
                      refreshedPaginationUnavailable = false;
                    } else {
                      // Offset is ignored. Keep the validated cache available to
                      // the user; records beyond it are not exposed by this API.
                      if (countEndpointUnavailableRef.current) refreshedCountIsLowerBound = true;
                      refreshedPaginationUnavailable = true;
                    }
                  } else if (countEndpointUnavailableRef.current) {
                    refreshedCountIsLowerBound = true;
                  }
                } else if (knownTotal !== null) {
                  refreshedTotalCount = Math.min(knownTotal, cacheRows.length);
                  refreshedCountIsLowerBound = false;
                  refreshedPaginationUnavailable = false;
                }
              } else if (refreshedTotalCount === null) {
                // A changing first page can make an unverified cache unsafe.
                refreshedTotalCount = result.length;
                refreshedCountIsLowerBound = result.length >= MEETINGS_PAGE_SIZE;
              }
            } else if (refreshedTotalCount === null) {
              refreshedTotalCount = result.length;
              refreshedCountIsLowerBound = result.length >= MEETINGS_PAGE_SIZE;
            }
            lastCountFallbackRevisionRef.current = mutationRevision;
            lastCountFallbackAtRef.current = Date.now();
          } catch {
            if (refreshedTotalCount === null) {
              refreshedTotalCount = result.length;
              refreshedCountIsLowerBound = result.length >= MEETINGS_PAGE_SIZE;
            }
            lastCountFallbackRevisionRef.current = mutationRevision;
            lastCountFallbackAtRef.current = Date.now();
          }
        }

        if (cancelled
          || mutationRevision !== meetingMutationRevisionRef.current
          || refreshSequence !== meetingRefreshSequenceRef.current) return;

        if (refreshedTotalCount !== null) {
          setMeetingTotalCount(refreshedTotalCount);
          setMeetingTotalCountIsLowerBound(refreshedCountIsLowerBound);
        }
        if (refreshedPaginationUnavailable !== null) {
          setMeetingHistoryPaginationUnavailable(refreshedPaginationUnavailable);
        }
        // Refresh the newest page while retaining older pages already loaded.
        // Keep the server offset aligned with the contiguous, deduplicated list.
        const currentMeetings = meetingsRef.current;
        const refreshedIds = new Set(result.map((meeting) => meeting.id));
        const previouslyLoadedOlder = currentMeetings.length > MEETINGS_PAGE_SIZE
          ? currentMeetings.slice(MEETINGS_PAGE_SIZE).filter((meeting) => !refreshedIds.has(meeting.id))
          : [];
        const mergedMeetings = [...result, ...previouslyLoadedOlder];
        meetingsRef.current = mergedMeetings;
        setMeetings(mergedMeetings);
        if (!loadingOlderMeetingsRef.current) {
          meetingHistoryNextOffsetRef.current = mergedMeetings.length;
        }
        // The Windows desktop app creates sessions automatically when a supported
        // meeting window appears. Prefer its active session so the workspace follows
        // the user's meeting without requiring a manual meeting-selection click.
        const autoMeeting = result.find(
          (meeting) => meeting.status === "active" && meeting.audio_source === "desktop_auto",
        );
        const preferred = autoMeeting ?? result.find((meeting) => meeting.status === "active") ?? result[0];
        setSelectedMeetingId((current) => {
          const currentStillExists = Boolean(current && (
            result.some((meeting) => meeting.id === current)
            || meetingsRef.current.some((meeting) => meeting.id === current)
          ));
          if (userPinnedMeetingSelectionRef.current && currentStillExists) return current;
          if (autoMeeting) return autoMeeting.id;
          if (currentStillExists) return current;
          return preferred?.id ?? null;
        });
        if (firstLoad) {
          setShowCreateForm(result.length === 0);
          setConnection(preferred?.status === "active" ? "connecting" : "disconnected");
          setConnectionMessage(preferred?.audio_source === "desktop_auto"
            ? "Automatic meeting capture detected. Loading live context…"
            : preferred?.status === "active"
              ? "Connecting to the selected meeting..."
              : "Create a session or enable the Contexa Contexa Desktop app.");
          setSessionMessage("");
          firstLoad = false;
        } else if (autoMeeting) {
          setConnectionMessage("Automatic meeting capture is active for this meeting.");
        }
      } catch (error) {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "Could not load meeting sessions.";
          setSessionMessage(`${message} Check that the API and database are running.`);
        }
      } finally {
        if (!cancelled && isFirstLoad) setMeetingsLoading(false);
      }
    }

    void loadMeetings();
    const interval = window.setInterval(() => void loadMeetings(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const desktop = window.contexaDesktop;
    if (!isDesktopApp || !desktop?.onTranscript || !selectedMeetingId) return;

    // Desktop auto-capture owns a separate backend WebSocket from the renderer.
    // Subscribe to its IPC transcript events so interim Deepgram results can drive
    // the green live-preview card; finalized segments are also reflected immediately
    // and remain reconciled with the regular database transcript polling.
    const unsubscribe = desktop.onTranscript((payload) => {
      const message = payload as ServerMessage;
      if (
        message.type !== "transcript.segment"
        || message.meeting_id !== selectedMeetingId
        || !message.segment
      ) return;

      if (message.diagnostics) {
        setTranscriptionDiagnosticsState({ meetingId: selectedMeetingId, diagnostics: message.diagnostics });
      }
      const segment = message.segment;
      if (message.is_final || segment.is_final) {
        setTranscriptSegments((current) => {
          const withoutDuplicate = current.filter((item) => item.id !== segment.id);
          return [...withoutDuplicate, { ...segment, is_final: true }].sort(
            (a, b) => a.start_seconds - b.start_seconds,
          );
        });
        setInterimTranscript((current) =>
          current && Math.abs(current.start_seconds - segment.start_seconds) < 0.75
            ? null
            : current,
        );
      } else {
        setInterimTranscript(segment);
      }
    });

    return unsubscribe;
  }, [selectedMeetingId]);

  useEffect(() => {
    if (!isDesktopApp || !window.contexaDesktop) return;
    let cancelled = false;

    async function refreshDesktopStatus() {
      try {
        const status = await window.contexaDesktop?.getStatus();
        if (!cancelled && status) setDesktopStatus(status);
      } catch (error) {
        if (!cancelled) setDesktopActionMessage(error instanceof Error ? error.message : "Could not read desktop capture status.");
      }
    }

    void refreshDesktopStatus();
    const interval = window.setInterval(() => void refreshDesktopStatus(), 2500);
    const unsubscribeMeetingMicState = window.contexaDesktop.onMeetingMicState((state) => {
      setDesktopStatus((current) => current
        ? {
          ...current,
          meetingAppMuteState: state,
          microphoneSignal: state === "unmuted" ? current.microphoneSignal : "not_detected",
        }
        : current);
    });
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      unsubscribeMeetingMicState();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadTranscriptionStatus() {
      try {
        const response = await fetch(`${API_BASE}/api/transcription/status`);
        if (!response.ok) throw new Error(await responseError(response));
        const result = (await response.json()) as { configured: boolean; provider?: string };
        if (cancelled) return;
        setTranscriptionConfigured(result.configured);
        setTranscriptionProvider(result.provider || "speech-to-text provider");
      } catch {
        if (!cancelled) setTranscriptionConfigured(false);
      }
    }

    void loadTranscriptionStatus();
    // The Electron window can appear while Docker/FastAPI are still starting. Retry
    // the local status endpoint so the UI recovers instead of remaining stuck at setup.
    const interval = window.setInterval(() => void loadTranscriptionStatus(), 15000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadMemoryStatus() {
      try {
        const response = await fetch(`${API_BASE}/api/memory/status`);
        if (!response.ok) throw new Error(await responseError(response));
        const result = (await response.json()) as { configured: boolean; model?: string; message?: string; schema_ready?: boolean; automatic_extraction?: boolean; extraction_timing?: string };
        if (cancelled) return;
        setMemoryConfigured(result.configured);
        if (!result.configured) setMemoryMessage(result.message || "Structured memory is not configured.");
      } catch {
        if (!cancelled) {
          setMemoryConfigured(false);
          setMemoryMessage("Could not check structured-memory provider status.");
        }
      }
    }

    void loadMemoryStatus();
    const interval = window.setInterval(() => void loadMemoryStatus(), 15000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!selectedMeetingId) return () => { cancelled = true; };

    async function loadTranscript() {
      try {
        const response = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(selectedMeetingId!)}/transcript`);
        if (!response.ok) throw new Error(await responseError(response));
        const segments = (await response.json()) as TranscriptSegment[];
        if (cancelled) return;
        // Polling lets the workspace receive transcript segments produced by the
        // separate background companion process, while remaining compatible with
        // the browser's own WebSocket-driven capture mode.
        setTranscriptSegments(segments);
      } catch (error) {
        if (!cancelled) {
          const detail = error instanceof Error ? error.message : "Unknown error";
          setCaptureMessage(`Could not load this meeting's saved transcript: ${detail}`);
        }
      }
    }

    void loadTranscript();
    const interval = selectedMeetingStatus === "active"
      ? window.setInterval(() => void loadTranscript(), 1800)
      : null;
    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
    };
  }, [selectedMeetingId, selectedMeetingStatus]);

  useEffect(() => {
    let cancelled = false;
    let terminal = false;
    if (!selectedMeetingId) return () => { cancelled = true; };

    async function loadMemory() {
      if (terminal || cancelled) return;
      try {
        const response = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(selectedMeetingId!)}/memory`);
        if (response.ok) {
          const items = (await response.json()) as MemoryItem[];
          if (!cancelled) setMemoryItems(items);
        }
        const statusResponse = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(selectedMeetingId!)}/memory/status`);
        if (statusResponse.ok) {
          const job = (await statusResponse.json()) as { status?: string; message?: string };
          if (!cancelled && job.status && job.status !== "not_started" && job.message) {
            setMemoryMessage(job.message);
          }
          if (selectedMeetingStatus === "ended" && job.status
            && !["queued", "processing"].includes(job.status)) {
            terminal = true;
          }
        }
      } catch {
        // Keep last known memory visible during brief local API restarts.
      }
    }
    void loadMemory();
    const shouldPoll = selectedMeetingStatus === "active" || selectedMeetingStatus === "ended";
    const interval = shouldPoll ? window.setInterval(() => void loadMemory(), 2500) : null;
    return () => {
      cancelled = true;
      if (interval !== null) window.clearInterval(interval);
    };
  }, [selectedMeetingId, selectedMeetingStatus]);

  useEffect(() => {
    if (activeTab !== "transcript" || !transcriptFocus) return;
    const target = document.getElementById(`transcript-segment-${transcriptFocus.segmentId}`);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    const request = transcriptFocus.request;
    const timeout = window.setTimeout(() => {
      setTranscriptFocus((current) => current?.request === request ? null : current);
    }, 1800);
    return () => window.clearTimeout(timeout);
  }, [activeTab, transcriptFocus]);

  useEffect(() => {
    let cancelled = false;

    async function checkBackend() {
      try {
        const response = await fetch(`${API_BASE}/health`, { cache: "no-store" });
        if (!response.ok) throw new Error("Backend health check failed.");
        if (!cancelled) setBackendHealth("online");
      } catch {
        if (!cancelled) setBackendHealth("offline");
      }
    }

    void checkBackend();
    const interval = window.setInterval(() => void checkBackend(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!selectedMeetingId || selectedMeetingStatus !== "active") {
      socketRef.current = null;
      return;
    }

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const host = window.location.hostname || "127.0.0.1";
    const base = WS_BASE || `${protocol}://${host}:8000`;
    const socket = new WebSocket(
      `${base}/ws/meeting/${encodeURIComponent(selectedMeetingId)}`,
    );
    socketRef.current = socket;

    socket.onopen = () => {
      if (socketRef.current !== socket) return;
      setConnection("connected");
      setConnectionMessage("Connected to the selected meeting session.");
    };

    socket.onmessage = (event: MessageEvent<string>) => {
      if (socketRef.current !== socket) return;

      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        setConnectionMessage("Received an unrecognized server message.");
        return;
      }

      switch (message.type) {
        case "connection.established":
          setConnectionMessage(`Connected to ${message.title ?? "the selected meeting"}.`);
          break;
        case "pong":
          setConnectionMessage("WebSocket connection test successful.");
          break;
        case "message.received":
          if (message.message_type === "audio.start") {
            setCaptureMessage("Backend acknowledged the start of audio capture.");
          } else if (message.message_type === "audio.stop") {
            setInterimTranscript(null);
            setCaptureMessage("Audio stream finalized; pending transcript results are being saved.");
          } else if (message.message_type === "question") {
            setConnectionMessage("Question delivered. AI answering is not implemented yet.");
          } else {
            setConnectionMessage(`Backend acknowledged: ${message.message_type ?? "message"}.`);
          }
          break;
        case "transcription.ready":
          setCaptureMessage(`Connected to ${message.provider ?? transcriptionProvider} streaming transcription (${message.model ?? "configured model"}). Waiting for audible speech from the selected source.`);
          break;
        case "transcript.segment": {
          firstTranscriptReceivedRef.current = true;
          if (message.diagnostics) {
            setTranscriptionDiagnosticsState({ meetingId: selectedMeetingId, diagnostics: message.diagnostics });
          }
          if (firstTranscriptTimeoutRef.current !== null) {
            window.clearTimeout(firstTranscriptTimeoutRef.current);
            firstTranscriptTimeoutRef.current = null;
          }
          const segment = message.segment;
          if (!segment) break;
          if (message.is_final || segment.is_final) {
            setTranscriptSegments((current) => {
              const withoutDuplicate = current.filter((item) => item.id !== segment.id);
              return [...withoutDuplicate, { ...segment, is_final: true }].sort(
                (a, b) => a.start_seconds - b.start_seconds,
              );
            });
            setInterimTranscript((current) =>
              current && Math.abs(current.start_seconds - segment.start_seconds) < 0.75
                ? null
                : current,
            );
            setCaptureMessage(message.speech_final
              ? "Final transcript segment saved."
              : "Transcript segment finalized and saved.");
          } else {
            setInterimTranscript(segment);
          }
          break;
        }
        case "audio.chunk.received": {
          setAudioChunksAcknowledged((count) => count + 1);
          const byteLength = message.byte_length ?? 0;
          if ((message.audio_chunks_missing ?? 0) > 0) {
            setCaptureMessage(`Audio delivery gap detected: ${message.audio_chunks_missing} chunk(s), estimated ${message.audio_missing_ms ?? 0} ms missing. Later transcript timestamps were adjusted; missing speech cannot be reconstructed.`);
          } else {
            // Tiny WebM chunks are often silence/near-silence. They are a warning sign,
            // not definitive proof, so keep capture active and explain the selected source.
            smallAudioAckCountRef.current = byteLength <= 400 ? smallAudioAckCountRef.current + 1 : 0;
            if (!firstTranscriptReceivedRef.current && smallAudioAckCountRef.current >= 6) {
              setCaptureMessage(
                captureSourceAtStartRef.current === "desktop"
                  ? "Audio chunks are reaching Deepgram, but they are almost silent and no words have returned. Desktop mode excludes your physical mic. Make sure sound is playing through the selected Zoom window; to test your mic, stop and select Microphone only."
                  : captureSourceAtStartRef.current === "tab"
                    ? "Audio chunks are reaching Deepgram, but they are almost silent and no words have returned. Check that the selected meeting tab is playing audio and tab-audio sharing is enabled."
                    : "Audio chunks are reaching Deepgram, but they are almost silent and no words have returned. Check Windows microphone privacy, the selected input device, and the microphone meter."
              );
            } else {
              setCaptureMessage(`Audio forwarded to ${transcriptionProvider} (${byteLength} bytes). Waiting for transcript…`);
            }
          }
          break;
        }
        case "memory.status":
          setMemoryConfigured(Boolean(message.configured));
          if (message.message && !message.configured) setMemoryMessage(message.message);
          break;
        case "memory.items": {
          if (message.meeting_id !== selectedMeetingId || !Array.isArray(message.items)) break;
          setMemoryItems((current) => {
            const byId = new Map(current.map((item) => [item.id, item]));
            for (const item of message.items ?? []) byId.set(item.id, item);
            return [...byId.values()].sort((a, b) => a.start_seconds - b.start_seconds);
          });
          setMemoryMessage(`${message.item_count ?? message.items.length} structured memory item(s) updated from the transcript.`);
          break;
        }
        case "memory.processed":
          setMemoryMessage(`Structured memory checked ${message.processed_segments ?? 0} transcript segment(s); ${message.item_count ?? 0} item(s) created or updated.`);
          break;
        case "memory.error":
          setMemoryMessage(message.message ?? "Structured memory extraction failed.");
          break;
        case "transcription.error": {
          const detail = message.message ?? "The transcription provider returned an error.";
          setCaptureMessage(detail);
          const recorder = mediaRecorderRef.current;
          if (recorder && recorder.state !== "inactive") {
            void stopCapture().then(() => setCaptureMessage(detail));
          }
          break;
        }
        case "error":
          setConnectionMessage(message.message ?? "The server returned an error.");
          break;
        default:
          setConnectionMessage("Received a response from the meeting service.");
      }
    };

    socket.onerror = () => {
      if (socketRef.current !== socket) return;
      setConnectionMessage("Could not connect. Check that FastAPI is running.");
    };

    socket.onclose = () => {
      if (socketRef.current !== socket) return;
      socketRef.current = null;
      setConnection("disconnected");
      setConnectionMessage("Disconnected from the meeting service.");
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        void stopCapture();
      }
    };

    return () => {
      if (socketRef.current === socket) socketRef.current = null;
      socket.close();
    };
    // This WebSocket belongs to exactly one selected active meeting session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMeetingId, selectedMeetingStatus]);

  function sendMessage(payload: Record<string, unknown>): boolean {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setConnectionMessage("Not connected. Select an active meeting and start the API.");
      return false;
    }
    socket.send(JSON.stringify(payload));
    return true;
  }

  async function loadOlderMeetings() {
    if (loadingOlderMeetingsRef.current || !hasMoreMeetingHistory) return;

    const offset = Math.max(meetingHistoryNextOffsetRef.current, meetingsRef.current.length);
    const total = meetingTotalCount;
    if (!meetingTotalCountIsLowerBound && total !== null && offset >= total) return;

    const mutationRevision = meetingMutationRevisionRef.current;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15_000);
    loadingOlderMeetingsRef.current = true;
    setLoadingOlderMeetings(true);
    setSessionMessage("");

    try {
      const cachedRows = meetingHistoryPrefetchRef.current;
      let page: Meeting[];
      if (offset < cachedRows.length) {
        // Use the validated prefetch first. It allows the next 50 rows to load
        // even when a stale local API returns page one for every offset.
        page = cachedRows.slice(offset, offset + MEETINGS_PAGE_SIZE);
      } else {
        const response = await fetch(
          `${API_BASE}/api/meetings?limit=${MEETINGS_PAGE_SIZE}&offset=${offset}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!response.ok) throw new Error(await responseError(response));

        const payload: unknown = await response.json();
        if (!Array.isArray(payload)) {
          throw new Error("The meeting-history API returned an unexpected response. Restart the Contexa backend and try again.");
        }
        page = payload as Meeting[];
      }
      if (mutationRevision !== meetingMutationRevisionRef.current) return;

      const currentMeetings = meetingsRef.current;
      const existingIds = new Set(currentMeetings.map((meeting) => meeting.id));
      const additions = page.filter((meeting) => meeting && typeof meeting.id === "string" && !existingIds.has(meeting.id));

      // If offset is ignored by an older, still-running API process, the server
      // repeats page one. Do not silently append nothing or leave a disabled button.
      if (page.length > 0 && additions.length === 0) {
        setMeetingHistoryPaginationUnavailable(true);
        throw new Error(
          "The meeting-history API returned records that are already loaded. No additional page was added, and the existing meeting history was left unchanged.",
        );
      }

      const nextOffset = offset + page.length;
      meetingHistoryNextOffsetRef.current = nextOffset;

      if (page.length < MEETINGS_PAGE_SIZE) {
        // A short or empty page is authoritative proof that the history ends here.
        setMeetingTotalCount(nextOffset);
        setMeetingTotalCountIsLowerBound(false);
        setMeetingHistoryPaginationUnavailable(false);
      } else if (meetingTotalCountIsLowerBound || meetingTotalCount === null) {
        // Never turn an already verified exact total (e.g. exactly 100 meetings)
        // back into a lower bound merely because the count endpoint is unavailable.
        setMeetingTotalCount(nextOffset);
        setMeetingTotalCountIsLowerBound(true);
      }

      const mergedMeetings = [...currentMeetings, ...additions];
      meetingsRef.current = mergedMeetings;
      setMeetings(mergedMeetings);

      if (page.length === 0) {
        setMeetingTotalCount(offset);
        setMeetingTotalCountIsLowerBound(false);
        setMeetingHistoryPaginationUnavailable(false);
      } else {
        setMeetingHistoryPaginationUnavailable(false);
      }
    } catch (error) {
      const detail = controller.signal.aborted
        ? "Loading older meetings timed out after 15 seconds. Check that the Contexa backend is responding, then retry."
        : error instanceof Error ? error.message : "Could not load older meetings.";
      setSessionMessage(`Could not load older meetings: ${detail}`);
    } finally {
      window.clearTimeout(timeoutId);
      loadingOlderMeetingsRef.current = false;
      setLoadingOlderMeetings(false);
    }
  }

  async function deleteMeeting(meeting: Meeting) {
    const confirmation = [
      `Permanently delete “${meeting.title}”?`,
      "This removes the meeting, transcript, structured memories and Ask Contexa chat history.",
      meeting.status === "active" ? "If this meeting is still being captured, stop capture before deleting it." : "",
      "This action cannot be undone.",
    ].filter(Boolean).join("\n\n");
    if (deletingMeetingId || !window.confirm(confirmation)) return;

    setDeletingMeetingId(meeting.id);
    setSessionMessage("");
    try {
      const response = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meeting.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await responseError(response));

      meetingMutationRevisionRef.current += 1;
      meetingRefreshSequenceRef.current += 1;
      meetingHistoryPrefetchRef.current = [];
      meetingHistoryPrefetchTotalRef.current = null;
      const remaining = meetingsRef.current.filter((item) => item.id !== meeting.id);
      meetingsRef.current = remaining;
      meetingHistoryNextOffsetRef.current = remaining.length;
      setMeetings(remaining);
      setMeetingTotalCount((count) => count === null ? null : Math.max(0, count - 1));
      setMeetingHistoryPaginationUnavailable(false);

      if (selectedMeetingId === meeting.id) {
        const replacement = remaining[0] ?? null;
        userPinnedMeetingSelectionRef.current = true;
        setSelectedMeetingId(replacement?.id ?? null);
        setTranscriptSegments([]);
        setInterimTranscript(null);
        setMemoryItems([]);
        setContextOverviewState((current) => current?.meetingId === meeting.id ? null : current);
        setChatMessages([]);
        setChatMeetingId(null);
        setActiveTab("ask");
        setShowCreateForm(!replacement);
        setConnection(replacement?.status === "active" ? "connecting" : "disconnected");
        setConnectionMessage(replacement?.status === "active" ? "Connecting to the selected meeting…" : "Select an active meeting to connect.");
      }
      setSessionMessage(`Deleted meeting “${meeting.title}”. Its saved transcript and related data were removed.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Could not delete the meeting.";
      setSessionMessage(`Could not delete “${meeting.title}”: ${detail}`);
    } finally {
      setDeletingMeetingId(null);
    }
  }

  function runContextRecovery(intent: "catch_up" | "lost") {
    const prompt = intent === "catch_up" ? CATCH_UP_PROMPT : LOST_CONTEXT_PROMPT;
    void sendMeetingQuestion(prompt, intent, "meeting");
  }

  function selectMeeting(nextId: string | null) {
    userPinnedMeetingSelectionRef.current = true;
    setTranscriptFocus(null);
    const nextMeeting = meetings.find((meeting) => meeting.id === nextId) ?? null;
    setShowCreateForm(false);
    setSessionMessage("");
    setTranscriptSegments([]);
    setInterimTranscript(null);
    setSelectedMeetingId(nextId);
    setConsentConfirmed(false);
    setActiveTab("transcript");
    setConnection(nextMeeting?.status === "active" ? "connecting" : "disconnected");
    setConnectionMessage(
      nextMeeting?.status === "active"
        ? "Connecting to the selected meeting…"
        : "This meeting is saved. Select an active meeting to connect.",
    );
  }

  async function createMeeting(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = newMeetingTitle.trim();
    if (!title || creatingMeeting || captureActive) return;

    setCreatingMeeting(true);
    setSessionMessage("");
    try {
      const response = await fetch(`${API_BASE}/api/meetings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) throw new Error(await responseError(response));

      const created = (await response.json()) as Meeting;
      meetingMutationRevisionRef.current += 1;
      meetingRefreshSequenceRef.current += 1;
      meetingHistoryPrefetchRef.current = [];
      meetingHistoryPrefetchTotalRef.current = null;
      userPinnedMeetingSelectionRef.current = true;
      const updatedMeetings = [created, ...meetingsRef.current.filter((meeting) => meeting.id !== created.id)];
      meetingsRef.current = updatedMeetings;
      meetingHistoryNextOffsetRef.current = updatedMeetings.length;
      setMeetings(updatedMeetings);
      setMeetingTotalCount((count) => count === null ? null : count + 1);
      setMeetingHistoryPaginationUnavailable(false);
      setSelectedMeetingId(created.id);
      setConnection("connecting");
      setConnectionMessage("Connecting to the new meeting session...");
      setNewMeetingTitle("");
      setShowCreateForm(false);
      setSessionMessage(`Created session “${created.title}”.`);
      setActiveTab("transcript");
      setConsentConfirmed(false);
      setAudioChunksSent(0);
      setAudioChunksAcknowledged(0);
      setTranscriptSegments([]);
      setInterimTranscript(null);
      setCaptureMessage("Audio capture has not started.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not create the meeting.";
      setSessionMessage(`${message} Ensure the database migration has been applied.`);
    } finally {
      setCreatingMeeting(false);
    }
  }

  async function endMeeting() {
    if (!selectedMeeting || selectedMeeting.status !== "active") return;
    setSessionMessage("");

    try {
      if (selectedMeeting.audio_source === 'desktop_auto') {
        const desktop = window.contexaDesktop;
        if (!desktop?.endAutoCapturedMeeting) {
          throw new Error('The desktop capture controller is unavailable. Restart Contexa and try again.');
        }
        const desktopResult = await desktop.endAutoCapturedMeeting(selectedMeeting.id);
        if (!desktopResult.ok) throw new Error(desktopResult.message || 'Could not stop desktop meeting capture.');
        setDesktopStatus(desktopResult.status);
      }
      if (mediaRecorderRef.current) await stopCapture();
      const response = await fetch(`${API_BASE}/api/meetings/${selectedMeeting.id}/end`, {
        method: "POST",
      });
      if (!response.ok) throw new Error(await responseError(response));
      const ended = (await response.json()) as Meeting;
      setMeetings((current) => current.map((meeting) => meeting.id === ended.id ? ended : meeting));
      setConnection("disconnected");
      setSessionMessage(`Meeting “${ended.title}” has ended. Its session record is preserved.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not end the meeting.";
      setSessionMessage(message);
    }
  }

  function releaseCaptureStreams() {
    captureStreamsRef.current.forEach((stream) => {
      stream.getTracks().forEach((track) => track.stop());
    });
    captureStreamsRef.current = [];
    const audioContext = audioContextRef.current;
    audioContextRef.current = null;
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close().catch(() => undefined);
    }
  }

  async function finalizeCapture() {
    if (captureFinalizingRef.current) return;
    captureFinalizingRef.current = true;

    try {
      await sendQueueRef.current;
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "audio.stop", source: captureSourceAtStartRef.current }));
      }
      setCaptureMessage(
        audioDeliveryFailedRef.current
          ? "Capture stopped, but one or more audio chunks may not have been delivered."
          : "Capture stopped. Audio was streamed to Deepgram; finalized transcript segments are saved, and raw audio is not stored.",
      );
    } catch {
      setCaptureMessage("Capture stopped, but some queued audio could not be delivered.");
    } finally {
      if (firstChunkTimeoutRef.current !== null) {
        window.clearTimeout(firstChunkTimeoutRef.current);
        firstChunkTimeoutRef.current = null;
      }
      if (firstTranscriptTimeoutRef.current !== null) {
        window.clearTimeout(firstTranscriptTimeoutRef.current);
        firstTranscriptTimeoutRef.current = null;
      }
      releaseCaptureStreams();
      mediaRecorderRef.current = null;
      setCaptureActive(false);
      const resolve = stopCaptureResolverRef.current;
      stopCaptureResolverRef.current = null;
      stopCapturePromiseRef.current = null;
      captureFinalizingRef.current = false;
      resolve?.();
    }
  }

  function stopCapture(): Promise<void> {
    if (stopCapturePromiseRef.current) return stopCapturePromiseRef.current;

    const recorder = mediaRecorderRef.current;
    if (!recorder) {
      releaseCaptureStreams();
      setCaptureActive(false);
      return Promise.resolve();
    }

    const pending = new Promise<void>((resolve) => {
      stopCaptureResolverRef.current = resolve;
      if (recorder.state !== "inactive") recorder.stop();
      // If state is already inactive, the browser may have fired stop due to
      // the shared tab ending; its onstop handler will resolve this promise.
    });
    stopCapturePromiseRef.current = pending;
    return pending;
  }

  async function startCapture() {
    if (captureStarting) return;
    if (!selectedMeeting || selectedMeeting.status !== "active") {
      setCaptureMessage("Create or select an active meeting before capturing audio.");
      return;
    }
    if (!consentConfirmed) {
      setCaptureMessage("Confirm that you have permission to capture this meeting first.");
      return;
    }
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setCaptureMessage("The meeting connection is not ready. Wait for Connected and try again.");
      return;
    }
    if (!navigator.mediaDevices || typeof MediaRecorder === "undefined") {
      setCaptureMessage("This browser does not expose microphone recording APIs. Try the latest Chrome or Edge on localhost.");
      return;
    }
    if (mediaRecorderRef.current) {
      setCaptureMessage("An audio capture session is already active. Use Stop capture first.");
      return;
    }

    setCaptureStarting(true);
    setCaptureMessage(
      audioSource === "microphone"
        ? "Requesting microphone permission. Microphone-only mode can capture room sounds."
        : audioSource === "desktop"
          ? "Choose the meeting application window. Meeting audio and your microphone use separate channels; window-audio support varies by browser."
          : "Choose the meeting browser tab and enable Share tab audio. Meeting audio and your microphone are kept on separate channels.",
    );

    let sourceStream: MediaStream | null = null;
    let microphoneStream: MediaStream | null = null;
    let composedStream: MediaStream | null = null;
    try {
      const statusResponse = await fetch(`${API_BASE}/api/transcription/status`);
      if (!statusResponse.ok) throw new Error(await responseError(statusResponse));
      const status = (await statusResponse.json()) as { configured: boolean; provider?: string };
      setTranscriptionConfigured(status.configured);
      setTranscriptionProvider(status.provider || "deepgram");
      if (!status.configured) {
        setCaptureMessage("Streaming transcription is not configured. Add DEEPGRAM_API_KEY to the repository-root .env file, then restart FastAPI.");
        return;
      }

      if (audioSource === "tab" || audioSource === "desktop") {
        if (typeof navigator.mediaDevices.getDisplayMedia !== "function") {
          throw new Error("This browser does not support tab/screen capture. Try current Chrome or Edge.");
        }
        // These options are hints; browser support varies. Prefer selected-window audio,
        // and explicitly exclude entire-system audio so unrelated notifications/music
        // are not silently captured. Do not fall back to the physical microphone.
        const displayCaptureOptions: DisplayMediaStreamOptions & {
          systemAudio?: "exclude";
          windowAudio?: "window";
          selfBrowserSurface?: "exclude";
        } = {
          video: true,
          audio: true,
          systemAudio: "exclude",
          windowAudio: "window",
          selfBrowserSurface: "exclude",
        };
        sourceStream = await navigator.mediaDevices.getDisplayMedia(displayCaptureOptions);
        if (audioSource === "desktop") {
          const selectedSurface = sourceStream.getVideoTracks()[0]?.getSettings().displaySurface;
          // Browser fallback is fail-closed: only accept a browser-confirmed window.
          if (selectedSurface !== "window") {
            sourceStream.getTracks().forEach((track) => track.stop());
            sourceStream = null;
            throw new Error("For meeting-only browser fallback, select the meeting application window—not Entire Screen. Automatic per-application capture is provided by the Contexa Windows desktop app.");
          }
        }
        // Browser capture needs one permission action per session. Mix the meeting
        // source and the local mic so the transcript includes both remote participants
        // and the user. Echo cancellation/noise suppression reduce speaker bleed.
        microphoneStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } else {
        if (typeof navigator.mediaDevices.getUserMedia !== "function") {
          throw new Error("This browser does not expose microphone access. Use a current browser on http://127.0.0.1:5173.");
        }
        sourceStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      }

      const sourceAudioTracks = sourceStream.getAudioTracks();
      if (sourceAudioTracks.length === 0) {
        sourceStream.getTracks().forEach((track) => track.stop());
        microphoneStream?.getTracks().forEach((track) => track.stop());
        sourceStream = null;
        microphoneStream = null;
        setCaptureMessage(
          audioSource === "desktop"
            ? "The browser did not return audio for that window. Use the Contexa Windows desktop app for reliable app-specific audio capture."
            : audioSource === "tab"
              ? 'The browser picker returned no audio track. Choose the meeting tab and enable "Share tab audio".'
              : "The browser returned no microphone audio track. Check site permissions and that an input device is connected.",
        );
        return;
      }

      let audioTracks: MediaStreamTrack[] = sourceAudioTracks;
      if ((audioSource === "tab" || audioSource === "desktop") && microphoneStream) {
        if (microphoneStream.getAudioTracks().length === 0) {
          throw new Error("Microphone permission was granted but the browser returned no microphone audio track.");
        }
        const audioContext = new AudioContext({ latencyHint: "interactive" });
        audioContextRef.current = audioContext;
        const destination = audioContext.createMediaStreamDestination();
        // Preserve provenance as two independent audio channels instead of mixing
        // the user's microphone into the remote meeting audio. Channel 0 is the
        // selected tab/window; channel 1 is the local microphone.
        destination.channelCount = 2;
        destination.channelCountMode = "explicit";
        destination.channelInterpretation = "discrete";
        const merger = audioContext.createChannelMerger(2);
        const connectMonoInput = (stream: MediaStream, gain: number, destinationChannel: number) => {
          const sourceNode = audioContext.createMediaStreamSource(stream);
          sourceNode.channelCount = 1;
          sourceNode.channelCountMode = "explicit";
          const gainNode = audioContext.createGain();
          gainNode.gain.value = gain;
          sourceNode.connect(gainNode).connect(merger, 0, destinationChannel);
        };
        connectMonoInput(new MediaStream(sourceAudioTracks), 0.9, 0);
        connectMonoInput(new MediaStream(microphoneStream.getAudioTracks()), 0.8, 1);
        merger.connect(destination);
        await audioContext.resume();
        composedStream = destination.stream;
        audioTracks = composedStream.getAudioTracks();
      }

      const selectedTrack = audioTracks[0];
      if (!selectedTrack || selectedTrack.readyState !== "live" || !selectedTrack.enabled) {
        sourceStream.getTracks().forEach((track) => track.stop());
        sourceStream = null;
        setCaptureMessage("The selected audio source is not live or is disabled. Check the selected audio source and retry.");
        return;
      }

      captureStreamsRef.current = [sourceStream, ...(microphoneStream ? [microphoneStream] : []), ...(composedStream ? [composedStream] : [])];
      captureSourceAtStartRef.current = audioSource;
      setAudioChunksSent(0);
      setAudioChunksAcknowledged(0);
      sendQueueRef.current = Promise.resolve();
      audioDeliveryFailedRef.current = false;
      captureFinalizingRef.current = false;
      firstAudioChunkReceivedRef.current = false;
      firstTranscriptReceivedRef.current = false;
      smallAudioAckCountRef.current = 0;
      audioChunkSequenceRef.current = 0;
      lastRecorderTimecodeRef.current = null;

      setCaptureMessage(
        `Audio device ready (${selectedTrack.label || "audio track"}). Initializing recorder…`,
      );

      // Only audio tracks are recorded/sent. For tab/window mode, audioTracks is the
      // WebAudio mix of the meeting source plus the user's microphone.
      const audioOnlyStream = new MediaStream(audioTracks);
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ].find((candidate) => MediaRecorder.isTypeSupported(candidate));
      const recorder = mimeType
        ? new MediaRecorder(audioOnlyStream, { mimeType })
        : new MediaRecorder(audioOnlyStream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size === 0) {
          setCaptureMessage(audioSource === "desktop" ? "The selected meeting window is currently producing no audio, or this browser cannot capture its output. Check the window audio-sharing option." : audioSource === "microphone" ? "Recorder emitted an empty chunk. Check that the microphone is not muted and the input meter is moving." : "The selected browser tab is not producing captured audio. Check Share tab audio.");
          return;
        }

        firstAudioChunkReceivedRef.current = true;
        if (firstChunkTimeoutRef.current !== null) {
          window.clearTimeout(firstChunkTimeoutRef.current);
          firstChunkTimeoutRef.current = null;
        }

        const chunk = event.data;
        let chunkDurationMs = 1000;
        if (Number.isFinite(event.timecode)) {
          const previousTimecode = lastRecorderTimecodeRef.current;
          if (previousTimecode !== null) {
            const measuredDuration = event.timecode - previousTimecode;
            if (measuredDuration >= 100 && measuredDuration <= 10_000) {
              chunkDurationMs = measuredDuration;
            }
          }
          lastRecorderTimecodeRef.current = event.timecode;
        }
        setCaptureMessage(`Captured ${chunk.size} bytes of audio; sending to the selected meeting…`);
        sendQueueRef.current = sendQueueRef.current
          .then(async () => {
            const activeSocket = socketRef.current;
            if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
              throw new Error("WebSocket is no longer connected. Create/select an active session and reconnect.");
            }
            if (activeSocket.bufferedAmount > 4_000_000) {
              throw new Error("Audio send queue is congested. Stop capture and reconnect.");
            }
            const bytes = await chunk.arrayBuffer();
            activeSocket.send(JSON.stringify({
              type: "audio.chunk.meta",
              sequence: audioChunkSequenceRef.current++,
              duration_ms: chunkDurationMs,
            }));
            activeSocket.send(bytes);
            setAudioChunksSent((count) => count + 1);
            setCaptureMessage(`Sent an audio chunk (${bytes.byteLength} bytes). Waiting for backend acknowledgement…`);
          })
          .catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : "Unknown delivery error.";
            audioDeliveryFailedRef.current = true;
            setCaptureMessage(`Audio delivery failed: ${detail}`);
          });
      };

      recorder.onerror = () => {
        setCaptureMessage("The browser's MediaRecorder reported an error. Stop capture and check microphone permissions.");
        if (recorder.state !== "inactive") void stopCapture();
      };
      recorder.onstop = () => {
        void finalizeCapture();
      };

      // Ended audio/video tracks should release capture cleanly.
      captureStreamsRef.current.forEach((captureStream) => {
        captureStream.getTracks().forEach((track) => {
          track.addEventListener("ended", () => {
            if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
              void stopCapture();
            }
          }, { once: true });
        });
      });

      const splitSourceChannels = (audioSource === "tab" || audioSource === "desktop") && Boolean(microphoneStream);
      if (!sendMessage({
        type: "audio.start",
        source: audioSource,
        mime_type: recorder.mimeType,
        channels: splitSourceChannels ? 2 : 1,
        multichannel: splitSourceChannels,
        chunk_interval_ms: 1000,
      })) {
        recorder.ondataavailable = null;
        mediaRecorderRef.current = null;
        releaseCaptureStreams();
        setCaptureMessage("Could not start capture because the backend WebSocket disconnected.");
        return;
      }

      recorder.start(1000);
      setCaptureActive(true);
      setCaptureMessage(
        `Recorder started (${recorder.mimeType || "browser-selected audio format"}). Waiting for the first audio chunk…`,
      );
      firstTranscriptTimeoutRef.current = window.setTimeout(() => {
        if (mediaRecorderRef.current === recorder && recorder.state === "recording" && !firstTranscriptReceivedRef.current) {
          setCaptureMessage(
            audioSource === "desktop"
              ? "Deepgram is connected but has returned no transcript yet. The logs show desktop mode, which does not capture your physical mic. Check that audible Zoom output is coming from the selected window; choose Microphone only to test your mic."
              : audioSource === "tab"
                ? "Deepgram is connected but has returned no transcript yet. Verify that the selected meeting tab is playing audio and Share tab audio is enabled."
                : "Deepgram is connected but has returned no transcript yet. Check the selected microphone in Windows sound settings and ensure its input meter moves while you speak."
          );
        }
      }, 12000);
      firstChunkTimeoutRef.current = window.setTimeout(() => {
        const activeRecorder = mediaRecorderRef.current;
        if (
          activeRecorder === recorder &&
          activeRecorder.state === "recording" &&
          !firstAudioChunkReceivedRef.current
        ) {
          const trackInfo = sourceStream?.getAudioTracks()
            .map((track) => `${track.readyState}${track.enabled ? "/enabled" : "/disabled"}${track.muted ? "/muted" : "/unmuted"}`)
            .join(", ") || "no audio tracks";
          setCaptureMessage(
            audioSource === "desktop"
              ? `Recorder is active but no window-audio chunk has arrived after 5 seconds (${trackInfo}). Check the Zoom window's audio-sharing option and browser/OS support.`
              : `Recorder is active but no audio chunk has arrived after 5 seconds (${trackInfo}). Check the selected audio source and its permissions.`,
          );
        }
      }, 5000);
    } catch (error: unknown) {
      if (firstChunkTimeoutRef.current !== null) {
        window.clearTimeout(firstChunkTimeoutRef.current);
        firstChunkTimeoutRef.current = null;
      }
      if (firstTranscriptTimeoutRef.current !== null) {
        window.clearTimeout(firstTranscriptTimeoutRef.current);
        firstTranscriptTimeoutRef.current = null;
      }
      sourceStream?.getTracks().forEach((track) => track.stop());
      microphoneStream?.getTracks().forEach((track) => track.stop());
      composedStream?.getTracks().forEach((track) => track.stop());
      captureStreamsRef.current = [];
      if (audioContextRef.current && audioContextRef.current.state !== "closed") {
        void audioContextRef.current.close().catch(() => undefined);
      }
      audioContextRef.current = null;
      mediaRecorderRef.current = null;
      setCaptureActive(false);

      const name = error instanceof DOMException ? error.name : "";
      const detail = error instanceof Error ? error.message : "Unknown capture error.";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setCaptureMessage("Permission was denied or blocked. Allow the selected window/tab or microphone source in browser permissions, then retry.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setCaptureMessage(audioSource === "desktop" ? "The selected meeting-window audio source was not found. Choose the Zoom window and retry." : "No microphone/input device was found. Connect or enable a microphone and retry.");
      } else if (name === "NotReadableError" || name === "TrackStartError") {
        setCaptureMessage(audioSource === "desktop" ? "The browser could not read audio from that window. Check browser/OS support for window audio and retry." : "The microphone exists but cannot be read. Check Windows microphone privacy settings and close other apps using it.");
      } else if (name === "AbortError") {
        setCaptureMessage("Audio capture was interrupted by the browser. Retry and keep the capture picker open until selection completes.");
      } else {
        setCaptureMessage(`Could not start audio capture (${name || "error"}): ${detail}`);
      }
    } finally {
      setCaptureStarting(false);
    }
  }

  async function sendMeetingQuestion(
    questionValue: string,
    intent: "question" | "catch_up" | "lost" = "question",
    scopeOverride?: "meeting" | "broader" | "research",
  ) {
    const question = questionValue.trim();
    const meetingId = selectedMeetingId;
    const requestScope = scopeOverride ?? chatScope;
    if (!meetingId || !question || chatSending) return;

    const userMessage: ChatMessage = {
      id: `pending-user-${Date.now()}`, role: "user", content: question, scope: requestScope, intent,
    };
    const previousMessages = chatMeetingId === meetingId ? chatMessages : [];
    setChatMeetingId(meetingId);
    setChatMessages([...previousMessages, userMessage]);
    setChatQuestion("");
    setChatSending(true);
    try {
      const response = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, scope: requestScope, intent }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const result = await response.json() as {
        meeting_answer: string; broader_context: string | null; research_summary: string | null;
        evidence: ChatEvidence[]; external_sources: { title: string; url: string; snippet: string }[];
        scope: "meeting" | "broader" | "research"; retrieval_mode: string;
        user_message_id: string; assistant_message_id: string;
      };
      setChatMessages((messages) => [
        ...messages.map((message) => message.id === userMessage.id ? { ...message, id: result.user_message_id } : message),
        {
          id: result.assistant_message_id, role: "assistant", content: result.meeting_answer,
          broaderContext: result.broader_context, researchSummary: result.research_summary,
          evidence: result.evidence, externalSources: result.external_sources,
          scope: result.scope, intent, retrievalMode: result.retrieval_mode,
        },
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error.";
      setChatMessages((messages) => [...messages, {
        id: `assistant-error-${Date.now()}`, role: "assistant",
        content: `I couldn't answer that yet. ${detail}`, scope: requestScope, intent, error: true,
      }]);
    } finally {
      setChatSending(false);
    }
  }

  async function submitMeetingQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await sendMeetingQuestion(chatQuestion, "question");
  }

  async function clearMeetingChatHistory() {
    if (!selectedMeetingId || chatClearing || !window.confirm("Clear the saved Ask Contexa conversation for this meeting? Transcript and meeting memory will remain.")) return;
    setChatClearing(true);
    try {
      const response = await fetch(`${API_BASE}/api/meetings/${encodeURIComponent(selectedMeetingId)}/chat/history`, { method: "DELETE" });
      if (!response.ok) throw new Error(await responseError(response));
      setChatMessages([]);
      setChatMeetingId(selectedMeetingId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error.";
      setSessionMessage(`Could not clear chat history: ${detail}`);
    } finally {
      setChatClearing(false);
    }
  }


  function openChatEvidence(evidence: ChatEvidence) {
    const target = transcriptSegments.find((segment) => segment.id === evidence.segment_id);
    if (target) requestTranscriptFocus(target.id);
    else setActiveTab("transcript");
  }

  async function extractSavedMemory() {
    if (!selectedMeetingId || extractingMemory) return;
    if (!memoryConfigured) {
      setMemoryMessage(memoryMessage || "Check GROQ_API_KEY and the memory database migration status, then restart FastAPI.");
      return;
    }

    const meetingId = selectedMeetingId;
    setExtractingMemory(true);
    setMemoryMessage("Adding transcript processing to the persistent memory queue…");
    try {
      const response = await fetch(
        `${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/memory/extract`,
        { method: "POST" },
      );
      if (!response.ok) throw new Error(await responseError(response));
      const queued = await response.json() as { status: string; message: string };
      if (queued.status === "skipped") {
        setMemoryMessage(queued.message);
        return;
      }
      setMemoryMessage("Memory extraction is queued. You can continue using the meeting workspace.");

      // The backend owns retries and restart recovery. The UI only polls durable status.
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        const [statusResponse, memoryResponse] = await Promise.all([
          fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/memory/status`),
          fetch(`${API_BASE}/api/meetings/${encodeURIComponent(meetingId)}/memory`),
        ]);
        if (memoryResponse.ok) {
          const items = await memoryResponse.json() as MemoryItem[];
          if (selectedMeetingId === meetingId) setMemoryItems(items);
        }
        if (!statusResponse.ok) continue;
        const status = await statusResponse.json() as {
          status?: string; message?: string; processed_segments?: number; item_count?: number;
        };
        if (status.status === "succeeded" || status.status === "skipped") {
          setMemoryMessage(status.message || `Memory extraction completed: ${status.item_count ?? 0} item(s) saved.`);
          break;
        }
        if (status.status === "dead" || status.status === "failed") {
          setMemoryMessage(status.message || "Memory extraction could not complete. Check the backend job status and logs.");
          break;
        }
        if (status.message) setMemoryMessage(status.message);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown extraction error.";
      setMemoryMessage(`Memory extraction could not be queued: ${detail}`);
    } finally {
      setExtractingMemory(false);
    }
  }


  function openTranscriptEvidence(item: MemoryItem) {
    const evidenceIds = item.evidence_segment_ids?.length
      ? item.evidence_segment_ids
      : item.source_segment_ids;
    const sourceSegment = transcriptSegments.find((segment) => evidenceIds.includes(segment.id));
    const fallbackSegment = transcriptSegments.reduce<TranscriptSegment | null>((closest, segment) => {
      if (!closest) return segment;
      return Math.abs(segment.start_seconds - item.start_seconds) < Math.abs(closest.start_seconds - item.start_seconds)
        ? segment
        : closest;
    }, null);
    const target = sourceSegment ?? fallbackSegment;
    if (target) requestTranscriptFocus(target.id);
    else setActiveTab("transcript");
  }

  async function toggleDesktopAutoCapture() {
    const desktop = window.contexaDesktop;
    if (!desktop || desktopBusy) return;
    setDesktopBusy(true);
    setDesktopActionMessage("");
    try {
      const result = desktopStatus?.autoCaptureEnabled
        ? await desktop.pauseAutoCapture()
        : await desktop.enableAutoCapture();
      setDesktopStatus(result.status);
      setDesktopActionMessage(result.message);
    } catch (error) {
      setDesktopActionMessage(error instanceof Error ? error.message : "Could not update Auto Capture.");
      try { setDesktopStatus(await desktop.getStatus()); } catch { /* best effort refresh */ }
    } finally {
      setDesktopBusy(false);
    }
  }

  const isAutoCaptureSession = selectedMeeting?.audio_source === "desktop_auto";
  const isAutoCaptureEnabled = isDesktopApp && desktopStatus?.autoCaptureEnabled === true;
  const isMeetingCapturing = captureActive || isAutoCaptureSession || desktopStatus?.captureActive === true;
  const decisionItems = selectedMemoryItems.filter((item) => ["decision", "open_question", "action_item", "argument"].includes(item.item_type));
  const confirmedDecisionItems = selectedMemoryItems.filter((item) => item.item_type === "decision");
  const actionItems = selectedMemoryItems.filter((item) => item.item_type === "action_item");
  const unresolvedItems = selectedMemoryItems.filter((item) => item.item_type === "open_question");
  const topicItems = selectedMemoryItems.filter((item) => ["topic", "fact"].includes(item.item_type));
  const catchupItems = selectedMemoryItems.filter((item) => ["decision", "proposal", "action_item", "open_question"].includes(item.item_type)).slice(-8).reverse();
  // Count meaningful speaker sources without counting unknown/null speaker IDs.
  // A dedicated microphone channel is counted as one local speaker.
  const speakerCount = new Set(
    transcriptSegments.map((segment) => {
      if (segment.audio_channel === 1) return "local-microphone";
      if (segment.audio_channel === 0) return `meeting-speaker-${segment.speaker_id ?? "unknown"}`;
      return segment.speaker_id === null ? null : `speaker-${segment.speaker_id}`;
    }).filter((speaker): speaker is string => speaker !== null),
  ).size;
  const overviewHighlights = [...selectedMemoryItems]
    .filter((item) => ["decision", "action_item", "open_question", "topic", "proposal"].includes(item.item_type))
    .sort((a, b) => {
      const priority: Partial<Record<MemoryItemType, number>> = {
        decision: 0,
        action_item: 1,
        open_question: 2,
        proposal: 3,
        topic: 4,
      };
      return (priority[a.item_type] ?? 5) - (priority[b.item_type] ?? 5)
        || a.start_seconds - b.start_seconds;
    })
    .slice(0, 3);
  const meetingDurationSeconds = transcriptSegments.reduce((max, segment) => Math.max(max, segment.end_seconds), 0);
  const formatDuration = (seconds: number) => seconds >= 3600
    ? `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
    : `${Math.floor(seconds / 60)}m`;
  const transcriptDuration = transcriptSegments.length ? formatDuration(meetingDurationSeconds) : "—";

  if (showWelcome) {
    return <WelcomeScreen themePreference={themePreference} onThemeChange={setThemePreference} onStart={() => setShowWelcome(false)} />;
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#home" aria-label="Contexa home">
          <img className="brand-logo" src="/contexa-logo.png" alt="" />
          <span className="brand-wordmark">Contexa</span>
        </a>

        <div className="sidebar-label">WORKSPACE</div>
        <button className="nav-item active" type="button" aria-current="page">
          <span className="nav-icon" aria-hidden="true">⌂</span>
          <span>Overview</span>
          <span className="nav-active-marker" />
        </button>

        <div className="sidebar-section-label sidebar-history-heading">
          <span>MEETING HISTORY</span>
          <span
            className="nav-count"
            title={meetingTotalCountIsLowerBound
              ? `At least ${(meetingTotalCount ?? meetings.length).toLocaleString()} meetings`
              : `${(meetingTotalCount ?? meetings.length).toLocaleString()} meetings total`}
          >
            {meetingTotalCountIsLowerBound
              ? `${(meetingTotalCount ?? meetings.length).toLocaleString()}+`
              : (meetingTotalCount ?? (meetings.length >= MEETINGS_PAGE_SIZE ? `${MEETINGS_PAGE_SIZE}+` : meetings.length)).toLocaleString()}
          </span>
        </div>
        <button
          className="sidebar-new-meeting"
          type="button"
          onClick={() => {
            userPinnedMeetingSelectionRef.current = true;
            setShowCreateForm(true);
            setSessionMessage("Name your new meeting.");
            window.setTimeout(() => newMeetingInputRef.current?.focus(), 0);
          }}
        >
          <span aria-hidden="true">＋</span> New meeting
        </button>
        <div className="sidebar-history-region">
          <div className="sidebar-meetings-list" aria-label="Meeting history">
            {meetingsLoading && meetings.length === 0 && (
              <p className="sidebar-empty-history">Loading meetings…</p>
            )}
            {!meetingsLoading && meetings.length === 0 && (
              <p className="sidebar-empty-history">No meetings yet</p>
            )}
            {meetings.map((meeting) => (
              <div className="sidebar-meeting-row" key={meeting.id}>
                <button
                  type="button"
                  className={`sidebar-meeting-item ${selectedMeetingId === meeting.id ? "selected" : ""}`}
                  onClick={() => selectMeeting(meeting.id)}
                  title={meeting.title}
                  aria-current={selectedMeetingId === meeting.id ? "true" : undefined}
                >
                  <span className={`sidebar-meeting-state ${meeting.status === "active" ? "is-active" : ""}`} />
                  <span className="sidebar-meeting-text">
                    <span className="sidebar-meeting-title">{meeting.title}</span>
                    <span className="sidebar-meeting-meta">
                      {meeting.status === "active" ? "In progress" : formatMeetingDate(meeting.created_at)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="sidebar-meeting-delete"
                  title={`Delete ${meeting.title}`}
                  aria-label={`Delete meeting ${meeting.title}`}
                  disabled={deletingMeetingId !== null}
                  onClick={() => void deleteMeeting(meeting)}
                >
                  {deletingMeetingId === meeting.id ? <span className="delete-spinner" aria-hidden="true">…</span> : (
                    <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                      <path d="M4.5 6h11M8 6V4.5h4V6m-6.5 0 .7 10h7.6l.7-10M8.5 8.5v5M11.5 8.5v5" />
                    </svg>
                  )}
                </button>
              </div>
            ))}
          </div>
          {meetings.length > 0 && (
            <button
              className={`sidebar-load-older${loadingOlderMeetings ? " is-loading" : ""}${!hasMoreMeetingHistory ? " is-complete" : ""}`}
              type="button"
              disabled={loadingOlderMeetings || !hasMoreMeetingHistory}
              onClick={() => void loadOlderMeetings()}
              title={!hasMoreMeetingHistory && meetingHistoryPaginationUnavailable
                ? "The running backend cannot fetch history beyond the older rows it has already provided."
                : !hasMoreMeetingHistory ? "All available meetings have been loaded." : undefined}
              aria-busy={loadingOlderMeetings}
              aria-live="polite"
            >
              {loadingOlderMeetings
                ? "Loading older meetings…"
                : hasMoreMeetingHistory
                  ? `Load ${olderMeetingCountLabel} older meetings`
                  : meetingHistoryPaginationUnavailable
                    ? "Older history unavailable"
                    : "All meetings loaded"}
            </button>
          )}
        </div>

        {isDesktopApp && (
          <div className="sidebar-capture-card">
            <div className="capture-card-topline">
              <span className={`capture-indicator ${isMeetingCapturing || isAutoCaptureEnabled ? "active" : ""}`} />
              <span>AUTO CAPTURE</span>
            </div>
            <strong>
              {isMeetingCapturing
                ? desktopStatus?.captureMode === "browser_tab" && desktopStatus.tabAudioStatus !== "connected"
                  ? "Meeting detected · meeting-tab audio not connected"
                  : "Capturing meeting"
                : isAutoCaptureEnabled ? "Monitoring for meetings" : "Paused"}
            </strong>
            {desktopStatus?.captureMode === "browser_tab" && (
              <p className={`capture-tab-audio-state ${desktopStatus.tabAudioStatus === "connected" ? "is-connected" : "is-pending"}`}>
                {desktopStatus.tabAudioStatus === "connected"
                  ? `Meeting-tab audio connected${desktopStatus.tabAudioTitle ? ` · ${desktopStatus.tabAudioTitle}` : ""}`
                  : desktopStatus.tabAudioStatus === "authorized_waiting"
                    ? "Meeting tab authorized · waiting for meeting audio."
                    : desktopStatus.tabAudioStatus === "unsupported_browser"
                    ? "Meeting-tab audio isn't supported in this browser yet."
                    : desktopStatus.tabAudioStatus === "bridge_unavailable"
                      ? "Meeting audio connection unavailable. Restart Contexa Desktop."
                      : "Connect meeting audio by clicking the Contexa extension on this meeting tab."}
              </p>
            )}
            {desktopStatus?.captureActive && (
              <div className="capture-source-summary" aria-label="Audio source status">
                <div className="capture-source-status-row">
                  <span>Meeting audio</span>
                  <strong className={desktopStatus.meetingAudioSignal === "active" ? "source-status-active" : ""}>
                    {desktopStatus.meetingAudioSignal === "active" ? "Receiving" : desktopStatus.meetingAudioSignal === "quiet" ? "Quiet" : "Waiting for audio"}
                  </strong>
                </div>
                <div className="capture-source-status-row">
                  <span>Microphone</span>
                  <strong className={desktopStatus.meetingAppMuteState === "not_tracked" || (desktopStatus.meetingAppMuteState === "unmuted" && desktopStatus.microphoneSignal === "active") ? "source-status-active" : ""}>
                    {desktopStatus.meetingAppMuteState === "muted"
                      ? "Muted"
                      : desktopStatus.meetingAppMuteState === "not_tracked"
                        ? desktopStatus.microphoneSignal === "active" ? "Active · mute not tracked" : "Capture on · mute not tracked"
                        : desktopStatus.meetingAppMuteState !== "unmuted"
                          ? "Paused · mute status unavailable"
                          : desktopStatus.microphoneSignal === "active"
                            ? "Active"
                            : desktopStatus.microphoneSignal === "quiet"
                              ? "Ready"
                              : "No signal"}
                  </strong>
                </div>
              </div>
            )}
            {desktopStatus?.captureActive && desktopStatus.audioDiagnostics && (
              <details className="capture-diagnostics-details">
                <summary>Audio diagnostics</summary>
                <p>
                  {desktopStatus.audioDiagnostics.forwardedFrames} frames forwarded · {desktopStatus.audioDiagnostics.suppressedSilentFrames} silent frames suppressed ·
                  {" "}mic backlog {desktopStatus.audioDiagnostics.microphoneBacklogMs} ms · mic queue overflow {desktopStatus.audioDiagnostics.microphoneDroppedMs} ms · meeting queue overflow {desktopStatus.audioDiagnostics.meetingDroppedMs} ms · buffered mic audio withheld by mute/privacy gate {desktopStatus.audioDiagnostics.microphonePrivacySuppressedMs ?? 0} ms.
                </p>
              </details>
            )}
            <button
              className={`capture-toggle-button ${desktopStatus?.autoCaptureEnabled ? "toggle-enabled" : ""}`}
              type="button"
              onClick={() => void toggleDesktopAutoCapture()}
              disabled={!desktopStatus || desktopBusy}
            >
              {desktopBusy ? "Updating…" : desktopStatus?.autoCaptureEnabled ? "Pause" : "Enable"}
            </button>
            {desktopStatus?.lastCaptureError && <p className="capture-card-error">{desktopStatus.lastCaptureError}</p>}
            {desktopActionMessage && <p className="capture-card-action-message" role="status">{desktopActionMessage}</p>}
            <div className="capture-card-footer"><span className="privacy-shield">◇</span> Raw audio not saved locally</div>
          </div>
        )}

      </aside>

      <main className="main-area" id="home">
        <header className="topbar">
          <div className="topbar-right">
            <ThemeModeSelect value={themePreference} onChange={setThemePreference} />
            <span className={`connection-pill ${backendHealth === "online" ? "online" : backendHealth === "checking" ? "connecting" : "disconnected"}`}>
              <span className="status-dot" />
              {backendHealth === "online" ? "Online" : backendHealth === "checking" ? "Checking…" : "Offline"}
            </span>
            <span className="environment-tag"><span className="environment-dot" />{isDesktopApp ? "DESKTOP" : "WEB"}</span>
          </div>
        </header>

        <div className="workspace">
          <section className="meeting-column">
            <div className="meeting-heading">
              <div>
                <div className="eyebrow"><span className="eyebrow-line" />MEETING</div>
                <h1>{selectedMeeting?.title ?? "Your meetings"}</h1>
                <p className="meeting-subtitle">
                  {selectedMeeting
                    ? `${selectedMeeting.status === "active" ? "In progress" : "Completed"} · ${formatMeetingDate(selectedMeeting.created_at)}`
                    : "Choose a meeting from history or create a new one."}
                </p>
              </div>
            </div>

            {showCreateForm && (
              <section className="session-manager surface-card create-meeting-panel" aria-label="Create meeting">
                <form className="session-create-form" onSubmit={createMeeting}>
                  <label className="sr-only" htmlFor="new-meeting-title">Meeting name</label>
                  <div className="session-create-row">
                    <input
                      ref={newMeetingInputRef}
                      id="new-meeting-title"
                      value={newMeetingTitle}
                      onChange={(event) => setNewMeetingTitle(event.target.value)}
                      placeholder="Meeting name"
                      maxLength={200}
                      required
                      disabled={creatingMeeting || captureActive || captureStarting}
                    />
                    <button type="submit" disabled={creatingMeeting || captureActive || captureStarting || !newMeetingTitle.trim()}>
                      {creatingMeeting ? "Creating…" : "Create meeting"}
                    </button>
                    <button className="create-cancel-button" type="button" onClick={() => { setShowCreateForm(false); setSessionMessage(""); }}>Cancel</button>
                  </div>
                </form>
                {sessionMessage && <p className="session-message" role="status">{sessionMessage}</p>}
              </section>
            )}

            {selectedMeeting?.status === "active" && (
              <div className="active-session-strip">
                <span><span className="status-dot" /> Meeting in progress</span>
                <button className="end-session-button" type="button" onClick={() => void endMeeting()} disabled={captureStarting || (captureActive && !mediaRecorderRef.current)}>
                  End meeting
                </button>
              </div>
            )}

            {sessionMessage && !showCreateForm && <p className="session-message" role="status">{sessionMessage}</p>}

            {selectedMeeting && (
              <section className="meeting-overview" aria-label="Meeting overview">
                <div className="overview-section-heading">
                  <div><span className="overview-eyebrow">OVERVIEW</span><h2>Meeting at a glance</h2></div>
                  <span className={`overview-source-pill ${selectedMeeting.status === "active" ? "is-live" : ""}`}>
                    {selectedMeeting.status === "active" ? "Live" : "Saved"}
                  </span>
                </div>

                <div className="overview-metrics" aria-label="Meeting metrics">
                  <div className="overview-metric">
                    <span className="overview-metric-icon metric-icon-duration" aria-hidden="true">◷</span>
                    <span className="overview-metric-copy"><span>Duration</span><strong>{transcriptDuration}</strong></span>
                  </div>
                  <div className="overview-metric">
                    <span className="overview-metric-icon metric-icon-speakers" aria-hidden="true">♟</span>
                    <span className="overview-metric-copy"><span>Speakers</span><strong>{speakerCount}</strong></span>
                  </div>
                  <div className="overview-metric">
                    <span className="overview-metric-icon metric-icon-transcript" aria-hidden="true">≋</span>
                    <span className="overview-metric-copy"><span>Transcript</span><strong>{transcriptSegments.length}</strong></span>
                  </div>
                  <div className="overview-metric">
                    <span className="overview-metric-icon metric-icon-memory" aria-hidden="true">✳</span>
                    <span className="overview-metric-copy"><span>Memory</span><strong>{selectedMemoryItems.length}</strong></span>
                  </div>
                </div>

                <section className="overview-card overview-highlights-card">
                  <div className="overview-card-heading">
                    <div><h3>Meeting summary</h3><p>Key points grounded in the saved discussion</p></div>
                    <button type="button" className="text-action" onClick={() => setActiveTab("memory")}>View memory <span>→</span></button>
                  </div>
                  {overviewHighlights.length > 0 ? (
                    <div className="overview-highlight-list">
                      {overviewHighlights.map((item) => (
                        <button className="overview-highlight-row" key={item.id} type="button" onClick={() => openTranscriptEvidence(item)} title="Open supporting transcript">
                          <span className={`overview-item-mark overview-mark-${item.item_type}`} />
                          <span className="overview-highlight-copy"><strong>{item.title}</strong><span>{item.content}</span></span>
                          <span className="overview-highlight-time">{formatTranscriptTime(item.start_seconds)} <span aria-hidden="true">↗</span></span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="overview-empty-state">
                      <strong>{transcriptSegments.length ? "Meeting memory is still being prepared" : "No meeting content yet"}</strong>
                      <p>{transcriptSegments.length ? "Your transcript is saved. Highlights will appear when structured memory is available." : "Start a supported meeting to see its transcript, summary and follow-ups here."}</p>
                      {selectedMeeting.status === "ended" && transcriptSegments.length > 0 && memoryConfigured && <button type="button" className="text-action" onClick={() => setActiveTab("memory")}>View memory status <span>→</span></button>}
                    </div>
                  )}
                </section>

                <div className="overview-cards-grid">
                  <OverviewListCard
                    title="Decisions"
                    tone="decision"
                    count={confirmedDecisionItems.length}
                    items={confirmedDecisionItems}
                    emptyText="No decisions recorded"
                    onViewAll={() => setActiveTab("decisions")}
                    onOpenEvidence={openTranscriptEvidence}
                  />
                  <OverviewListCard
                    title="Action items"
                    tone="action"
                    count={actionItems.length}
                    items={actionItems}
                    emptyText="No action items recorded"
                    onViewAll={() => setActiveTab("decisions")}
                    onOpenEvidence={openTranscriptEvidence}
                  />
                  <OverviewListCard
                    title="Topics"
                    count={topicItems.filter((item) => item.item_type === "topic").length}
                    items={topicItems.filter((item) => item.item_type === "topic")}
                    emptyText="No topics extracted yet"
                    onViewAll={() => setActiveTab("topic")}
                    onOpenEvidence={openTranscriptEvidence}
                    wide
                  />
                </div>

                {unresolvedItems.length > 0 && (
                  <section className="overview-open-questions">
                    <div className="overview-card-heading"><h3>Open questions</h3><span>{unresolvedItems.length}</span></div>
                    {unresolvedItems.slice(0, 2).map((item) => (
                      <button className="overview-open-question-row" key={item.id} type="button" onClick={() => openTranscriptEvidence(item)}>
                        <span>{item.title}</span><span>{formatTranscriptTime(item.start_seconds)} ↗</span>
                      </button>
                    ))}
                  </section>
                )}
              </section>
            )}

            <details className="manual-capture-details">
              <summary>
                <span className="manual-summary-icon">⌁</span>
                <span><strong>Advanced audio diagnostics</strong><small>Manual capture and troubleshooting</small></span>
                <span className="optional-label">ADVANCED</span>
              </summary>
              <p className="manual-capture-mute-note">
                Auto Capture blocks your microphone while the meeting is muted or mute status is unknown. Advanced manual capture is separate; stop it manually to stop its microphone stream.
              </p>
              <div className="meeting-actions">
                <div className="capture-source-row">
                  <label htmlFor="audio-source">Audio source</label>
                  <select id="audio-source" value={audioSource} onChange={(event) => setAudioSource(event.target.value as AudioSource)} disabled={captureActive}>
                    <option value="tab">Browser meeting tab + my microphone</option>
                    <option value="desktop">Desktop meeting window + my microphone (browser fallback)</option>
                    <option value="microphone">Microphone only (diagnostics; includes room sounds)</option>
                  </select>
                </div>
                <label className="consent-checkbox">
                  <input type="checkbox" checked={consentConfirmed} onChange={(event) => setConsentConfirmed(event.target.checked)} disabled={captureActive} />
                  <span>I have permission to capture this meeting. Audio streams to Deepgram; Contexa doesn't save raw audio.</span>
                </label>
                <div className="action-buttons">
                  <button
                    type="button"
                    className={captureActive ? "stop-capture-button" : "start-capture-button"}
                    onClick={() => captureActive ? void stopCapture() : void startCapture()}
                    disabled={captureStarting || (captureActive ? false : (effectiveConnection !== "connected" || !selectedMeeting || selectedMeeting.status !== "active" || !consentConfirmed))}
                  >
                    {captureStarting ? "Requesting permission…" : captureActive ? "■ Stop capture" : "Start manual capture"}
                  </button>
                  <span className="controls-note">{captureActive ? `${audioChunksSent} sent · ${audioChunksAcknowledged} received` : "Browser permissions are required."}</span>
                </div>
                <div className={`capture-status ${captureActive ? "is-active" : captureStarting ? "is-pending" : ""}`} role="status" aria-live="polite">
                  <span className="capture-status-dot" aria-hidden="true" />
                  <div><strong>{captureActive ? "Capture active" : captureStarting ? "Waiting for permission" : "Capture inactive"}</strong><p>{captureMessage}</p></div>
                </div>
              </div>
            </details>
          </section>

          <aside className="copilot-panel">
            <div className="copilot-heading">
              <div className="copilot-avatar"><span>C</span></div>
              <div className="copilot-title"><h2>Meeting context</h2></div>
              <span className={`mini-status ${selectedMeeting?.status === "ended" ? "saved" : effectiveConnection}`}>
                <span className="status-dot" />
                {selectedMeeting?.status === "ended" ? "Saved" : !selectedMeeting ? "No meeting" : effectiveConnection === "connected" ? "Live" : effectiveConnection === "connecting" ? "Connecting" : "Waiting"}
              </span>
            </div>
            <div className="copilot-tabs" role="tablist" aria-label="Meeting context views">
              {tabs.map((tab) => <button key={tab.id} id={`tab-${tab.id}`} type="button" role="tab" aria-selected={activeTab === tab.id} aria-controls="copilot-content" className={activeTab === tab.id ? "selected" : ""} onClick={() => setActiveTab(tab.id)}>{tab.label}</button>)}
            </div>
            <section className={`copilot-content panel-${activeTab}`} id="copilot-content" role="tabpanel" aria-labelledby={`tab-${activeTab}`}>
              {activeTab === "ask" && <div className="tab-content chat-tab-content">
                <div className="content-heading chat-heading">
                  <div><h3>Ask Contexa</h3><p>{chatHistoryLoading ? "Restoring saved conversation…" : "Meeting-grounded answers with clickable evidence."}</p></div>
                  <button className="text-action" type="button" onClick={() => void clearMeetingChatHistory()} disabled={!visibleChatMessages.length || chatClearing}>{chatClearing ? "Clearing…" : "Clear chat"}</button>
                </div>
                {!selectedMeetingId && <div className="transcript-empty"><span className="empty-symbol">✦</span><strong>Select a meeting to ask questions</strong><p>Choose a saved meeting or create one from the sidebar.</p></div>}
                {selectedMeetingId && visibleChatMessages.length === 0 && <div className="chat-welcome">
                  <div className="chat-welcome-icon" aria-hidden="true">✦</div>
                  <h4>Your meeting, answerable</h4>
                  <p>Ask what was decided, what someone said, or what an unfamiliar term means.</p>
                  <div className="chat-suggestions">
                    <button type="button" onClick={() => runContextRecovery("catch_up")}>Catch me up · recent timeline</button>
                    <button type="button" onClick={() => runContextRecovery("lost")}>I’m lost · explain current discussion</button>
                    <button type="button" onClick={() => void sendMeetingQuestion("What decisions and action items were explicitly recorded?")}>Decisions &amp; action items</button>
                    <button type="button" onClick={() => { setChatScope("broader"); setChatQuestion("Explain the main technical concept discussed and give related background."); }}>Explain a related concept</button>
                  </div>
                </div>}
                <div className="chat-thread" aria-live="polite">
                  {visibleChatMessages.map((message) => <article className={`chat-message chat-${message.role}${message.error ? " chat-error" : ""}`} key={message.id}>
                    <div className="chat-message-label">{message.role === "user" ? "You" : "Contexa"}</div>
                    <p>{message.content}</p>
                    {message.broaderContext && <div className="chat-broader-context"><div className="chat-context-label">Broader context <span>General model knowledge · not live web search</span></div><p>{message.broaderContext}</p></div>}
                    {message.researchSummary && <div className="chat-broader-context"><div className="chat-context-label">External research <span>Opt-in search results · separate from meeting record</span></div><p>{message.researchSummary}</p></div>}
                    {message.externalSources && message.externalSources.length > 0 && <div className="chat-evidence"><span>External sources</span>{message.externalSources.map((source) => <a className="chat-external-source" href={source.url} target="_blank" rel="noreferrer" key={`${message.id}-${source.url}`}><strong>{source.title}</strong><small>{source.snippet}</small></a>)}</div>}
                    {message.retrievalMode && message.role === "assistant" && <div className="chat-retrieval-mode">Context retrieval: {message.retrievalMode.startsWith("semantic_hybrid") ? "local semantic + keyword + time" : "keyword + time"}</div>}
                    {message.evidence && message.evidence.length > 0 && <div className="chat-evidence"><span>Meeting sources</span>{message.evidence.map((evidence, index) => <button type="button" key={`${message.id}-${evidence.segment_id}-${index}`} onClick={() => openChatEvidence(evidence)}><span>{formatTranscriptTime(evidence.start_seconds)}</span><q>{evidence.quote}</q><span aria-hidden="true">↗</span></button>)}</div>}
                    {message.role === "assistant" && !message.error && message.scope === "meeting" && (!message.evidence || message.evidence.length === 0) && <div className="chat-no-evidence">No matching transcript quote was found for this answer.</div>}
                  </article>)}
                  {chatSending && <div className="chat-thinking"><span className="chat-thinking-dots">•••</span>Checking the meeting context…</div>}
                  <div ref={chatBottomRef} />
                </div>
                <form className="chat-composer" onSubmit={(event) => void submitMeetingQuestion(event)}>
                  <div className="chat-scope-row" role="group" aria-label="Answer scope">
                    <button type="button" className={chatScope === "meeting" ? "active" : ""} onClick={() => setChatScope("meeting")}>Meeting only</button>
                    <button type="button" className={chatScope === "broader" ? "active" : ""} onClick={() => setChatScope("broader")}>Meeting + general context</button>
                    <button type="button" className={chatScope === "research" ? "active" : ""} onClick={() => setChatScope("research")}>External research (free-tier Tavily)</button>
                  </div>
                  <div className="chat-input-row">
                    <textarea value={chatQuestion} onChange={(event) => setChatQuestion(event.target.value)} placeholder={selectedMeetingId ? "Ask a question about this meeting…" : "Select a meeting first"} rows={2} maxLength={1200} disabled={!selectedMeetingId || chatSending} aria-label="Question for Contexa" onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
                    <button type="submit" disabled={!selectedMeetingId || !chatQuestion.trim() || chatSending} aria-label="Send question">{chatSending ? "…" : "↑"}</button>
                  </div>
                  <div className="chat-composer-footer"><span>{chatScope === "meeting" ? "Meeting transcript + memory only." : chatScope === "broader" ? "Meeting answer + separately labelled general knowledge." : "Tavily free Researcher plan (900-credit Contexa cap) or self-hosted SearXNG. No paid fallback."}</span><span>Enter to send · Shift+Enter for a new line</span></div>
                </form>
              </div>}

              {activeTab === "transcript" && <div className="tab-content">
                <div className="content-heading"><div><h3>Transcript</h3></div><span className={`preview-tag ${transcriptionConfigured ? "ready-tag" : ""}`}>{transcriptionConfigured === true ? "READY" : transcriptionConfigured === false ? "SETUP" : "CHECKING"}</span></div>
                {transcriptionConfigured === false && <div className="transcription-setup-notice"><strong>Transcription needs setup</strong><p>Add <code>DEEPGRAM_API_KEY</code> to the repository-root <code>.env</code> file, then restart Contexa. The key stays on the backend.</p></div>}
                {transcriptionDiagnostics && <details className="transcription-diagnostics-details">
                  <summary>Transcription diagnostics</summary>
                  <p>Latest Deepgram {transcriptionDiagnostics.result_kind} result: {transcriptionDiagnostics.result_latency_ms} ms after its audio · {transcriptionDiagnostics.audio_chunks_received} chunks / {transcriptionDiagnostics.audio_bytes_received.toLocaleString()} bytes received · {transcriptionDiagnostics.word_count} words · {transcriptionDiagnostics.speaker_count} speaker label(s) · {transcriptionDiagnostics.vad_gap_count} silence gaps restored ({transcriptionDiagnostics.vad_gap_ms} ms){(transcriptionDiagnostics.audio_chunks_missing ?? 0) > 0 ? ` · ${transcriptionDiagnostics.audio_chunks_missing} missing chunks (estimated ${transcriptionDiagnostics.audio_missing_ms ?? 0} ms)` : ""}{(transcriptionDiagnostics.audio_sequence_anomalies ?? 0) > 0 ? ` · ${transcriptionDiagnostics.audio_sequence_anomalies} sequence anomaly(s)` : ""}{(transcriptionDiagnostics.timestamp_invalid_words ?? 0) > 0 ? ` · ${transcriptionDiagnostics.timestamp_invalid_words} word timing issue(s)` : ""}{(transcriptionDiagnostics.possible_cross_channel_echoes ?? 0) > 0 ? ` · ${transcriptionDiagnostics.possible_cross_channel_echoes} possible cross-channel echo match(es)` : ""}{(transcriptionDiagnostics.provider_send_failures ?? 0) > 0 ? ` · ${transcriptionDiagnostics.provider_send_failures} provider send failure(s)` : ""}{(transcriptionDiagnostics.microphone_queue_dropped_ms ?? 0) > 0 ? ` · microphone queue overflow ${transcriptionDiagnostics.microphone_queue_dropped_ms} ms` : ""}{(transcriptionDiagnostics.meeting_queue_dropped_ms ?? 0) > 0 ? ` · meeting queue overflow ${transcriptionDiagnostics.meeting_queue_dropped_ms} ms` : ""}{(transcriptionDiagnostics.microphone_privacy_suppressed_ms ?? 0) > 0 ? ` · microphone intentionally withheld ${transcriptionDiagnostics.microphone_privacy_suppressed_ms} ms` : ""}{(transcriptionDiagnostics.source_counter_anomalies ?? 0) > 0 ? ` · ${transcriptionDiagnostics.source_counter_anomalies} source-counter reset(s)` : ""}.</p>
                </details>}
                {transcriptSegments.length === 0 && !interimTranscript && <div className="transcript-empty"><span className="empty-symbol">≋</span><strong>No transcript yet</strong><p>Transcript segments will appear here when capture starts.</p></div>}
                {interimTranscript && <div className="interim-transcript"><span className="transcript-live-dot" /><div><div className="transcript-speaker">{interimTranscript.audio_channel === 1 ? "You · microphone · live" : interimTranscript.speaker_id === null ? "Transcribing…" : `Speaker ${interimTranscript.speaker_id + 1} · live`}</div><p>{interimTranscript.text}</p></div></div>}
                {transcriptSegments.map((segment) => <article className={`transcript-segment ${transcriptFocus?.segmentId === segment.id && activeTab === "transcript" ? "transcript-segment-focused" : ""}`} id={`transcript-segment-${segment.id}`} data-start-seconds={segment.start_seconds} key={segment.id}><time>{formatTranscriptTime(segment.start_seconds)}</time><div className="transcript-segment-body"><div className="transcript-speaker">{segment.audio_channel === 1 ? "You · microphone" : segment.audio_channel === 0 ? (segment.speaker_id === null ? "Meeting participant" : `Meeting speaker ${segment.speaker_id + 1}`) : segment.speaker_id === null ? "Speaker not identified" : `Speaker ${segment.speaker_id + 1}`}{segment.quality_flags?.includes("possible_cross_channel_echo") ? <span className="transcript-quality-flag" title="Similar words were detected on the other audio channel at a nearby time. This may be acoustic bleed, but could also be genuine overlapping speech.">Possible mic/meeting echo</span> : null}</div><p>{segment.text}</p>{segment.words?.length ? <details className="word-timing-details"><summary>Word timing <span>＋</span></summary><div className="word-timing-list">{segment.words.map((word, index) => <span key={`${segment.id}-${index}`}>{word.punctuated_word ?? word.word} <small>{word.timing_valid === false ? "timing check failed" : word.language ? `${word.language} · ` : ""}{typeof word.start === "number" ? formatTranscriptTime(word.start) : ""}</small></span>)}</div></details> : null}</div></article>)}
                {transcriptSegments.length > 0 && <p className="transcript-persistence-note">✓ {transcriptSegments.length} finalized segment{transcriptSegments.length === 1 ? "" : "s"} saved for this meeting.</p>}
              </div>}

              {activeTab === "catchup" && <div className="tab-content recovery-tab-content">
                <div className="content-heading"><div><h3>Catch me up</h3><p>A chronological briefing of the recent discussion—not a full-meeting summary.</p></div><span className={`preview-tag ${latestCatchupAnswer ? "ready-tag" : ""}`}>{latestCatchupAnswer ? "UPDATED" : "READY"}</span></div>
                <div className="recovery-intro recovery-catchup-intro">
                  <strong>What happened while you were away?</strong>
                  <p>Contexa reviews the latest five minutes and organizes the discussion in time order: changes, proposals, decisions, follow-ups and open questions.</p>
                  <button className="recovery-primary-button" type="button" disabled={!selectedMeetingId || chatSending} onClick={() => runContextRecovery("catch_up")}>
                    {chatSending ? "Preparing briefing…" : "Catch me up on the last 5 minutes"}
                  </button>
                </div>
                {latestCatchupAnswer ? <article className="recovery-answer-card"><div className="recovery-answer-heading"><strong>Recent discussion briefing</strong><span>Meeting-grounded</span></div><p>{stripInternalTranscriptIds(latestCatchupAnswer.content)}</p>{latestCatchupAnswer.evidence?.length ? <div className="chat-evidence"><span>Supporting transcript</span>{latestCatchupAnswer.evidence.map((evidence, index) => <button type="button" key={`${latestCatchupAnswer.id}-${evidence.segment_id}-${index}`} onClick={() => openChatEvidence(evidence)}><span>{formatTranscriptTime(evidence.start_seconds)}</span><q>{evidence.quote}</q><span aria-hidden="true">↗</span></button>)}</div> : <div className="chat-no-evidence">No matching transcript quote was found for this briefing.</div>}</article> : <div className="recovery-empty-state">Your catch-up briefing will appear here after you request it.</div>}
                {catchupItems.length > 0 && <section className="recovery-highlights"><h4>Latest structured highlights</h4>{catchupItems.map((item) => <article className="memory-item-card" key={item.id}><div className="memory-card-top"><span className={`memory-type-tag type-${item.item_type}`}>{item.item_type.replaceAll("_", " ")}</span><time>{formatTranscriptTime(item.start_seconds)}</time></div><h4>{item.title}</h4><p>{item.content}</p></article>)}</section>}
                {!selectedMemoryItems.length && !transcriptSegments.length && <div className="transcript-empty"><span className="empty-symbol">↺</span><strong>No meeting content yet</strong><p>Start capturing a meeting before asking for a catch-up.</p></div>}
              </div>}

              {activeTab === "lost" && <div className="tab-content recovery-tab-content">
                <div className="content-heading"><div><h3>I’m lost</h3><p>An explanation of the current discussion and the context behind it.</p></div><span className={`preview-tag ${latestLostAnswer ? "ready-tag" : ""}`}>{latestLostAnswer ? "UPDATED" : "READY"}</span></div>
                <div className="recovery-intro recovery-lost-intro">
                  <strong>What are they talking about right now?</strong>
                  <p>Contexa starts with the latest topic, traces the relevant lead-in, explains why the discussion reached this point and identifies what is still being decided.</p>
                  <button className="recovery-primary-button" type="button" disabled={!selectedMeetingId || chatSending} onClick={() => runContextRecovery("lost")}>
                    {chatSending ? "Reconstructing context…" : "Explain the current discussion"}
                  </button>
                </div>
                {contextOverview?.current_topic && <article className="memory-item-card current-topic-highlight"><div className="memory-card-top"><span className="memory-type-tag type-topic">LATEST TOPIC</span><time>{formatTranscriptTime(contextOverview.current_topic.start_seconds)}</time></div><h4>{contextOverview.current_topic.title}</h4><p>{contextOverview.current_topic.content}</p><blockquote>{contextOverview.current_topic.evidence_quote}</blockquote></article>}
                {latestLostAnswer ? <article className="recovery-answer-card"><div className="recovery-answer-heading"><strong>Current discussion explained</strong><span>Meeting-grounded</span></div><p>{stripInternalTranscriptIds(latestLostAnswer.content)}</p>{latestLostAnswer.evidence?.length ? <div className="chat-evidence"><span>Supporting transcript</span>{latestLostAnswer.evidence.map((evidence, index) => <button type="button" key={`${latestLostAnswer.id}-${evidence.segment_id}-${index}`} onClick={() => openChatEvidence(evidence)}><span>{formatTranscriptTime(evidence.start_seconds)}</span><q>{evidence.quote}</q><span aria-hidden="true">↗</span></button>)}</div> : <div className="chat-no-evidence">No matching transcript quote was found for this explanation.</div>}</article> : <div className="recovery-empty-state">Your current-discussion explanation will appear here after you request it.</div>}
                {!selectedMemoryItems.length && !transcriptSegments.length && <div className="transcript-empty"><span className="empty-symbol">?</span><strong>No meeting context yet</strong><p>Start capturing a meeting before asking Contexa to explain its current discussion.</p></div>}
              </div>}

              {activeTab === "topic" && <div className="tab-content">
                <div className="content-heading"><div><h3>Current topic</h3><p>Latest topic extracted from this meeting’s memory.</p></div><span className={`preview-tag ${contextOverview?.current_topic ? "ready-tag" : ""}`}>{contextOverview?.current_topic ? "TRACKED" : "WAITING"}</span></div>
                {contextOverview?.current_topic && <article className="memory-item-card current-topic-highlight"><div className="memory-card-top"><span className="memory-type-tag type-topic">CURRENT TOPIC</span><time>{formatTranscriptTime(contextOverview.current_topic.start_seconds)}</time></div><h4>{contextOverview.current_topic.title}</h4><p>{contextOverview.current_topic.content}</p><blockquote>{contextOverview.current_topic.evidence_quote}</blockquote></article>}
                {topicItems.length === 0 ? <div className="transcript-empty"><span className="empty-symbol">⌖</span><strong>No topics extracted yet</strong><p>Topics and facts will appear here after structured memory has been processed.</p><button className="outline-button memory-inline-button" type="button" onClick={() => setActiveTab("memory")}>View meeting memory</button></div> : topicItems.map((item) => <article className="memory-item-card" key={item.id}><div className="memory-card-top"><span className={`memory-type-tag type-${item.item_type}`}>{item.item_type.replaceAll("_", " ")}</span><time>{formatTranscriptTime(item.start_seconds)}</time></div><h4>{item.title}</h4><p>{item.content}</p><blockquote>{item.evidence_quote}</blockquote></article>)}
              </div>}

              {activeTab === "decisions" && <div className="tab-content">
                <div className="content-heading"><div><h3>Decisions & follow-ups</h3></div><span className={`preview-tag ${decisionItems.length ? "ready-tag" : ""}`}>{decisionItems.length ? `${decisionItems.length} ITEMS` : "EMPTY"}</span></div>
                {decisionItems.length === 0 ? <div className="transcript-empty"><span className="empty-symbol">✓</span><strong>Nothing recorded yet</strong><p>Evidence-backed decisions, action items and open questions will appear here when the transcript has been processed.</p><button className="outline-button memory-inline-button" type="button" onClick={() => setActiveTab("memory")}>View meeting memory</button></div> : decisionItems.map((item) => <article className="memory-item-card" key={item.id}><div className="memory-card-top"><span className={`memory-type-tag type-${item.item_type}`}>{item.item_type.replaceAll("_", " ")}</span><time>{formatTranscriptTime(item.start_seconds)}</time></div><h4>{item.title}</h4><p>{item.content}</p><div className="memory-status-line">Status: {item.status}{item.decision_state ? ` · Decision state: ${item.decision_state}` : ""}{item.owner ? ` · Owner: ${item.owner}` : ""}</div><blockquote>{item.evidence_quote}</blockquote></article>)}
              </div>}

              {activeTab === "memory" && <div className="tab-content">
                <div className="content-heading memory-heading-row"><div><h3>Meeting memory</h3></div><span className={`preview-tag ${memoryConfigured ? "ready-tag" : ""}`}>{memoryConfigured === true ? "READY" : memoryConfigured === false ? "SETUP" : "CHECKING"}</span></div>
                {memoryConfigured === false && <div className="transcription-setup-notice"><strong>Memory extraction needs setup</strong><p>{memoryMessage || "Check the Groq API configuration and database migration status."} Keep the Groq key in the root <code>.env</code> file; never put it in frontend code.</p></div>}
                <div className="memory-toolbar"><span><strong>{selectedMemoryItems.length}</strong> saved item{selectedMemoryItems.length === 1 ? "" : "s"}</span><button className="outline-button" type="button" onClick={() => void extractSavedMemory()} disabled={!selectedMeetingId || !memoryConfigured || extractingMemory || transcriptSegments.length === 0}>{extractingMemory ? "Extracting…" : "Extract memory now"}</button></div>
                
                {memoryMessage && <p className="memory-feedback" role="status">{memoryMessage}</p>}
                {selectedMemoryItems.length === 0 && <div className="transcript-empty"><span className="empty-symbol">✳</span><strong>No memory items yet</strong><p>Memory appears after the meeting is processed.</p></div>}
                {selectedMemoryItems.map((item) => <article className="memory-item-card" key={item.id}><div className="memory-card-top"><span className={`memory-type-tag type-${item.item_type}`}>{item.item_type.replaceAll("_", " ")}</span><time>{formatTranscriptTime(item.start_seconds)}–{formatTranscriptTime(item.end_seconds)}</time></div><h4>{item.title}</h4><p>{item.content}</p>{(item.owner || item.decision_state || item.due_date_text || item.stance) && <div className="memory-status-line">{item.decision_state ? `Decision state: ${item.decision_state}` : ""}{item.decision_state && (item.owner || item.due_date_text || item.stance) ? " · " : ""}{item.owner ? `Owner: ${item.owner}` : ""}{item.owner && (item.due_date_text || item.stance) ? " · " : ""}{item.due_date_text ? `Due: ${item.due_date_text}` : ""}{item.due_date_text && item.stance ? " · " : ""}{item.stance ? `Argument: ${item.stance}` : ""}</div>}<blockquote>{item.evidence_quote}</blockquote><div className="memory-evidence-footer"><span>Status: {item.status}{item.decision_state ? ` · ${item.decision_state}` : ""}</span><span>{item.source_segment_ids.length} source segment{item.source_segment_ids.length === 1 ? "" : "s"}</span><span>{item.audio_channel === 1 ? "You · microphone" : item.audio_channel === 0 ? (item.speaker_id === null ? "Meeting participant" : `Meeting speaker ${item.speaker_id + 1}`) : item.speaker_id === null ? "Speaker not identified" : `Speaker ${item.speaker_id + 1}`}</span></div>{item.related_entities.length > 0 && <div className="memory-entity-list">{item.related_entities.map((entity) => <span key={entity}>{entity}</span>)}</div>}{Boolean(item.related_item_titles?.length) && <div className="memory-related-items"><span>Related memory</span>{item.related_item_titles?.map((title) => <span className="memory-related-chip" key={title}>{title}</span>)}</div>}{Boolean(item.lifecycle_history?.length) && <details className="memory-lifecycle-details"><summary>Lifecycle history ({item.lifecycle_history?.length})</summary>{item.lifecycle_history?.slice(-8).map((event, index) => <div className="memory-lifecycle-event" key={`${event.field}-${event.recorded_at}-${index}`}><div><strong>{event.field.replaceAll("_", " ")}</strong><span>{event.from ?? "New"} → {event.to ?? "Unknown"}</span></div><blockquote>{event.evidence_quote}</blockquote><small>{event.speaker_id === null ? "Speaker unknown" : `Speaker ${event.speaker_id + 1}`} · {event.audio_channel === 0 ? "Meeting audio" : event.audio_channel === 1 ? "Microphone" : "Channel unknown"} · {formatTranscriptTime(event.start_seconds)}</small></div>)}</details>}</article>)}
              </div>}
            </section>

            {selectedMeeting?.status === "active" && connection !== "connected" && (
              <div className="connection-feedback" role="status"><span className="feedback-dot" />{connectionMessage}</div>
            )}
          </aside>
        </div>
      </main>
    </div>
  );
}

export default App;
