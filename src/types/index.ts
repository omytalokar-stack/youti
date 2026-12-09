export type TabId = 'analytics' | 'gemini' | 'brain' | 'settings' | 'install';
export type PublishPrivacy = 'private' | 'public';

export interface ConnectedChannel {
  channelId: string;
  title: string;
  description?: string;
  totalViews: number;
  totalSubscribers: number | null;
  totalVideos: number;
}

export interface AutomationDiagnostic {
  channelId: string;
  scheduledHourIST: number;
  publishPrivacy: PublishPrivacy;
  lastAutoUploadDate: string | null;
  todayStatus: 'scheduled' | 'pending' | 'retrying' | 'uploaded';
  missedReason: string | null;
  lastMissedReason: string | null;
  lastError: string | null;
  lastRunAt: string | null;
  lastRunStatus: 'idle' | 'running' | 'succeeded' | 'failed';
  lastRunStep: string;
  nextRetryAt: string | null;
  succeededToday: boolean;
  pangeSystem: PangeSystemDiagnostic;
}

export interface PangeSystemDiagnostic {
  activeLevel: number;
  mode: 'experimenting' | 'locked_ecosystem';
  savedLevelsCount: number;
  currentExperiment: {
    variable: string;
    hypothesis: string;
    candidate: string | number;
  } | null;
  lastCheckpointSummary: string;
  bestUploadHourIST: number | null;
  consecutiveFailures: number;
}

export interface VideoMetric {
  videoId: string;
  title: string;
  thumbnail: string;
  uploadDate: string | null;
  views: number;
  likes?: number;
  subscribersGained: number;
  subscribersLost: number;
  watchTimeHours: number;
}

export interface ProvenTactic {
  id: string;
  title: string;
  impact: string;
  description: string;
  createdAt: string;
}

export interface MistakeLog {
  id: string;
  videoId: string;
  issue: string;
  retentionDropAt: string;
  ruleUpdated: string;
  resolvedAt: string | null;
}

export interface GeneratedShort {
  hook: string;
  script: string;
  title: string;
  description: string;
  tags: string[];
  subtitleBeats: Array<{
    start: number;
    end: number;
    text: string;
    highlightedWord: string;
  }>;
}

export interface PublishedShort {
  channelId: string;
  videoId: string;
  title: string;
  url: string;
  privacyStatus: PublishPrivacy;
  durationSeconds: number;
  uploadedAt: string;
  script?: string;
  scriptSource?: 'gemini' | 'offline-fallback';
  visualMode?: 'gemini-canvas' | 'offline-keyword-fallback' | 'provided-scene-code';
  learningWarning?: string;
}

export interface RenderPreview {
  videoUrl: string;
  title: string;
  hook: string;
  script: string;
  durationSeconds: number;
}

export interface ChatMessage {
  id: string;
  sender: 'user' | 'gemini';
  text: string;
  timestamp: string;
  modelUsed?: string;
  liked?: boolean;
  disliked?: boolean;
}

export interface AppSettings {
  selectedChannelId: string;
  selfCorrectionMode: boolean;
}
