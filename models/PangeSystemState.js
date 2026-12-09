import mongoose from 'mongoose';

const videoSnapshotSchema = new mongoose.Schema(
  {
    videoId: { type: String, required: true, trim: true },
    publishedAt: { type: Date, default: null },
    publishedAtIST: { type: String, default: '' },
    uploadHourIST: { type: Number, min: 0, max: 23, default: null },
    title: { type: String, default: '' },
    titlePattern: { type: String, default: '' },
    hookUsed: { type: String, default: '' },
    hookStyle: { type: String, default: '' },
    descriptionTemplate: { type: String, default: '' },
    tags: { type: [String], default: [] },
    views1h: { type: Number, min: 0, default: null },
    views3h: { type: Number, min: 0, default: null },
    views6h: { type: Number, min: 0, default: null },
    views12h: { type: Number, min: 0, default: null },
    views24h: { type: Number, min: 0, default: null },
    views7d: { type: Number, min: 0, default: null },
    latestViews: { type: Number, min: 0, default: null },
    latestMetricsAt: { type: Date, default: null },
    likes: { type: Number, min: 0, default: 0 },
    comments: { type: Number, min: 0, default: 0 },
    shares: { type: Number, min: 0, default: 0 },
    avgViewDuration: { type: Number, min: 0, default: 0 },
    avgViewPercentage: { type: Number, min: 0, default: 0 },
    performanceScore: { type: Number, min: 0, max: 100, default: 0 },
    checkpointHours: { type: [Number], default: [] },
    checkpointCapturedAt: { type: mongoose.Schema.Types.Mixed, default: {} },
    isTracked: { type: Boolean, default: true },
    activeExperimentId: { type: String, default: '' },
    winningSeoConfig: { type: mongoose.Schema.Types.Mixed, default: {} },
    winningHookPattern: { type: String, default: '' },
  },
  { _id: false },
);

const savedLevelSchema = new mongoose.Schema(
  {
    levelNumber: { type: Number, required: true, min: 1 },
    achievedAt: { type: Date, required: true },
    avgViews24h: { type: Number, min: 0, default: 0 },
    avgRetentionPct: { type: Number, min: 0, default: 0 },
    winningSeoConfig: { type: mongoose.Schema.Types.Mixed, default: {} },
    winningHourIST: { type: Number, min: 0, max: 23, default: 16 },
    winningHookPattern: { type: String, default: '' },
    tagsTemplate: { type: [String], default: [] },
  },
  { _id: false },
);

const activeExperimentSchema = new mongoose.Schema(
  {
    experimentId: { type: String, required: true },
    variable: {
      type: String,
      enum: ['titlePattern', 'hookStyle', 'descriptionKeywords', 'tagSet', 'uploadHourIST'],
      required: true,
    },
    hypothesis: { type: String, default: '' },
    control: { type: mongoose.Schema.Types.Mixed, default: null },
    candidate: { type: mongoose.Schema.Types.Mixed, default: null },
    startedAt: { type: Date, default: Date.now },
    baselineLevel: { type: Number, default: 0 },
  },
  { _id: false },
);

const pangeSystemStateSchema = new mongoose.Schema(
  {
    channelId: { type: String, required: true, unique: true, trim: true },
    videoSnapshots: { type: [videoSnapshotSchema], default: [] },
    savedLevels: { type: [savedLevelSchema], default: [] },
    currentActiveLevel: { type: Number, default: 0, min: 0 },
    activeExperiment: { type: activeExperimentSchema, default: null },
    consecutiveFailures: { type: Number, default: 0, min: 0 },
    mode: { type: String, enum: ['experimenting', 'locked_ecosystem'], default: 'experimenting' },
    lockedAt: { type: Date, default: null },
    lastLockEvaluationAt: { type: Date, default: null },
    lastScanAt: { type: Date, default: null },
    lastResearchAt: { type: Date, default: null },
    lastResearchError: { type: String, default: '' },
    lastCheckpointSummary: { type: String, default: '' },
    bestUploadHourIST: { type: Number, min: 0, max: 23, default: null },
  },
  { timestamps: true },
);

pangeSystemStateSchema.index({ channelId: 1, 'videoSnapshots.publishedAt': -1 });

export default mongoose.model('PangeSystemState', pangeSystemStateSchema);
