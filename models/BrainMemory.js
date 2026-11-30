import mongoose from 'mongoose';

const provenTacticSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    impact: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const mistakeLogSchema = new mongoose.Schema(
  {
    videoId: { type: String, required: true, trim: true },
    issue: { type: String, required: true, trim: true },
    retentionDropAt: { type: String, default: '' },
    ruleUpdated: { type: String, required: true, trim: true },
    resolvedAt: { type: Date, default: null },
  },
  { _id: true },
);

const videoMetricSchema = new mongoose.Schema(
  {
    videoId: { type: String, required: true, trim: true },
    title: { type: String, default: '' },
    uploadDate: { type: Date, default: null },
    views: { type: Number, default: 0, min: 0 },
    averageViewDuration: { type: Number, default: 0, min: 0 },
    averageViewPercentage: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const experimentNoteSchema = new mongoose.Schema(
  {
    hookAngle: { type: String, required: true, trim: true },
    visualMood: { type: String, required: true, trim: true },
    pacing: { type: String, required: true, trim: true },
    note: { type: String, required: true, trim: true },
    basedOnVideoIds: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const fallbackScriptHistorySchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    script: { type: String, required: true, trim: true },
  },
  { _id: false },
);

const brainMemorySchema = new mongoose.Schema(
  {
    channelId: { type: String, required: true, unique: true, trim: true },
    selfCorrectionMode: { type: Boolean, default: true },
    publishPrivacy: { type: String, enum: ['private', 'public'], default: 'private' },
    winningTopics: { type: [String], default: [] },
    winningHookPatterns: { type: [String], default: [] },
    topKeywords: { type: [String], default: [] },
    provenTactics: { type: [provenTacticSchema], default: [] },
    mistakeLogs: { type: [mistakeLogSchema], default: [] },
    recentVideoMetrics: { type: [videoMetricSchema], default: [] },
    brainDiagnosis: {
      diagnosis: { type: String, default: '' },
      hookAngle: { type: String, default: '' },
      visualMood: { type: String, default: '' },
      pacing: { type: String, default: '' },
      experimentNote: { type: String, default: '' },
      generatedAt: { type: Date, default: null },
    },
    experimentNotes: { type: [experimentNoteSchema], default: [] },
    lastAutonomousRun: { type: Date, default: null },
    lastFallbackScriptIndex: { type: Number, default: -1, min: -1 },
    recentFallbackScripts: { type: [fallbackScriptHistorySchema], default: [] },
  },
  { timestamps: true },
);

export default mongoose.model('BrainMemory', brainMemorySchema);
