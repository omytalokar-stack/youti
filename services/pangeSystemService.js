import { randomUUID } from 'node:crypto';
import PangeSystemState from '../models/PangeSystemState.js';
import VideoLog from '../models/VideoLog.js';
import YouTubeCredential from '../models/YouTubeCredential.js';
import AutomationLock from '../models/AutomationLock.js';
import { researchPangeExperiment } from './geminiService.js';
import { fetchPangeCheckpointMetrics } from './youtubeService.js';

export const PANGE_CHECKPOINTS = Object.freeze([
  { hours: 1, field: 'views1h' },
  { hours: 3, field: 'views3h' },
  { hours: 6, field: 'views6h' },
  { hours: 12, field: 'views12h' },
  { hours: 24, field: 'views24h' },
  { hours: 168, field: 'views7d' },
]);

export const PANGE_SNAPSHOT_LIMIT = 30;
export const PANGE_SAVED_LEVEL_LIMIT = 10;
export const PANGE_SCAN_INTERVAL_MS = 2 * 60 * 60 * 1000;
export const PANGE_MAX_HEAP_BYTES = 180 * 1024 * 1024;
const DEFAULT_PLATEAU_THRESHOLD_PCT = 5;
const SNAPSHOT_FIELDS = [
  'videoId', 'publishedAt', 'publishedAtIST', 'uploadHourIST', 'title', 'titlePattern',
  'hookUsed', 'hookStyle', 'descriptionTemplate', 'tags', 'views1h', 'views3h',
  'views6h', 'views12h', 'views24h', 'views7d', 'latestViews', 'latestMetricsAt',
  'likes', 'comments', 'shares', 'avgViewDuration', 'avgViewPercentage',
  'performanceScore', 'checkpointHours', 'checkpointCapturedAt', 'isTracked',
  'activeExperimentId', 'winningSeoConfig', 'winningHookPattern',
].join(' ');
const STATE_FIELDS = [
  'channelId', 'videoSnapshots', 'savedLevels', 'currentActiveLevel', 'activeExperiment',
  'consecutiveFailures', 'mode', 'lockedAt', 'lastLockEvaluationAt', 'lastScanAt',
  'lastResearchAt', 'lastResearchError', 'lastCheckpointSummary', 'bestUploadHourIST',
].join(' ');
const DEFAULT_SEO_CONFIG = {
  titlePattern: 'topic keyword followed by a curiosity gap',
  descriptionTemplate: '{title} | {topic keywords}\nDark Psychology | Human Behavior | Hindi',
};

function getISTParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

export function getPangeUploadTime(date = new Date()) {
  const parts = getISTParts(date);
  return {
    publishedAtIST: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        minute: '2-digit',
      }).format(date)
    }`,
    uploadHourIST: Number(parts.hour),
  };
}

function getTitlePattern(title = '') {
  if (/\?|？/u.test(title) || /\b(kyun|kaise|kya|why|how)\b/iu.test(title)) return 'curiosity-question';
  if (/\b(kyun|kaise|secret|trap|truth|asli)\b/iu.test(title)) return 'curiosity-gap';
  return 'keyword-first';
}

function getHookStyle(hook = '') {
  if (/\?|？/u.test(hook) || /\b(kya|kyun|kaise|why|how)\b/iu.test(hook)) return 'question';
  if (/\b(mat|never|stop|avoid|galti|trap)\b/iu.test(hook)) return 'contrarian-warning';
  if (/\d/u.test(hook)) return 'number-led';
  return 'curiosity-claim';
}

function getDescriptionTemplate(description = '') {
  const categoryLine = String(description).split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
  return categoryLine
    ? `{title} | ${categoryLine.slice(0, 180)}`
    : DEFAULT_SEO_CONFIG.descriptionTemplate;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

export function scorePangeVideo(video, maxViews = null) {
  const viewCount = Number(video.views24h ?? video.latestViews ?? 0);
  const maxViewCount = Math.max(1, Number(maxViews ?? viewCount));
  const viewSignal = Math.log1p(Math.max(0, viewCount)) / Math.log1p(maxViewCount);
  const retentionSignal = clamp(Number(video.avgViewPercentage ?? 0) / 100, 0, 1);
  const engagementCount = Number(video.likes ?? 0) + Number(video.comments ?? 0) + Number(video.shares ?? 0);
  const engagementRate = viewCount > 0 ? engagementCount / viewCount : 0;
  const engagementSignal = clamp(engagementRate / 0.1, 0, 1);
  return Math.round((viewSignal * 0.5 + retentionSignal * 0.35 + engagementSignal * 0.15) * 10000) / 100;
}

function average(items, getValue) {
  const values = items.map(getValue).filter((value) => Number.isFinite(value));
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function groupByBest(items, getKey, getValue) {
  const groups = new Map();
  for (const item of items) {
    const key = getKey(item);
    if (key === null || key === undefined || key === '') continue;
    const values = groups.get(key) ?? [];
    values.push(getValue(item));
    groups.set(key, values);
  }
  return [...groups.entries()]
    .map(([key, values]) => ({ key, average: average(values, (value) => value), sampleCount: values.length }))
    .sort((left, right) => right.average - left.average || right.sampleCount - left.sampleCount);
}

export function analyzePangePerformance(videos = []) {
  const eligible = videos.filter((video) => (
    Number.isFinite(Number(video.views24h ?? video.latestViews))
    && (video.views24h !== null || video.latestViews !== null)
  ));
  const maxViews = Math.max(1, ...eligible.map((video) => Number(video.views24h ?? video.latestViews ?? 0)));
  const scoredVideos = eligible.map((video) => ({
    videoId: video.videoId,
    views: Number(video.views24h ?? video.latestViews ?? 0),
    retentionPct: Number(video.avgViewPercentage ?? 0),
    score: scorePangeVideo(video, maxViews),
    uploadHourIST: video.uploadHourIST,
    titlePattern: video.titlePattern,
    hookStyle: video.hookStyle,
    tags: Array.isArray(video.tags) ? video.tags.slice(0, 15) : [],
  }));
  const bestByHour = groupByBest(eligible, (video) => video.uploadHourIST, (video) => (
    scorePangeVideo(video, maxViews)
  ));
  const bestByTitle = groupByBest(eligible, (video) => video.titlePattern, (video) => (
    scorePangeVideo(video, maxViews)
  ));
  const bestByHook = groupByBest(eligible, (video) => video.hookStyle, (video) => (
    scorePangeVideo(video, maxViews)
  ));
  const tagPerformance = new Map();
  for (const video of eligible) {
    for (const tag of (Array.isArray(video.tags) ? video.tags : []).slice(0, 15)) {
      const key = String(tag).trim().toLocaleLowerCase();
      if (!key) continue;
      const group = tagPerformance.get(key) ?? [];
      group.push(scorePangeVideo(video, maxViews));
      tagPerformance.set(key, group);
    }
  }
  const bestTags = [...tagPerformance.entries()]
    .map(([tag, scores]) => ({ tag, score: average(scores, (score) => score), sampleCount: scores.length }))
    .sort((left, right) => right.score - left.score || right.sampleCount - left.sampleCount)
    .slice(0, 10);
  return {
    sampleCount: eligible.length,
    scoredVideos,
    averageViews24h: average(
      eligible.filter((video) => video.views24h !== null),
      (video) => Number(video.views24h),
    ),
    averageRetentionPct: average(eligible, (video) => Number(video.avgViewPercentage)),
    bestUploadHourIST: bestByHour[0]?.key ?? null,
    bestTitlePattern: bestByTitle[0]?.key ?? null,
    bestHookStyle: bestByHook[0]?.key ?? null,
    bestTags,
    titlePatterns: bestByTitle,
    hookPatterns: bestByHook,
    hourPerformance: bestByHour,
  };
}

function getWinningLevel(state) {
  return (state.savedLevels ?? []).find((level) => level.levelNumber === state.currentActiveLevel)
    ?? [...(state.savedLevels ?? [])].sort((left, right) => right.levelNumber - left.levelNumber)[0]
    ?? null;
}

function makeSavedLevel(snapshot, levelNumber, now) {
  return {
    levelNumber,
    achievedAt: now,
    avgViews24h: Number(snapshot.views24h ?? 0),
    avgRetentionPct: Number(snapshot.avgViewPercentage ?? 0),
    winningSeoConfig: snapshot.winningSeoConfig ?? DEFAULT_SEO_CONFIG,
    winningHourIST: Number.isInteger(snapshot.uploadHourIST) ? snapshot.uploadHourIST : 16,
    winningHookPattern: snapshot.winningHookPattern || snapshot.hookStyle || 'curiosity-claim',
    tagsTemplate: (snapshot.tags ?? []).slice(0, 15),
  };
}

export function evaluatePange24hCheckpoint(state, snapshot, now = new Date()) {
  const next = structuredClone(state);
  const baseline = getWinningLevel(next);
  const beatsBenchmark = !baseline || (
    Number(snapshot.views24h ?? 0) > Number(baseline.avgViews24h ?? 0)
    && Number(snapshot.avgViewPercentage ?? 0) > Number(baseline.avgRetentionPct ?? 0)
  );
  if (beatsBenchmark) {
    const levelNumber = Math.max(0, ...(next.savedLevels ?? []).map((level) => level.levelNumber)) + 1;
    next.savedLevels = [...(next.savedLevels ?? []), makeSavedLevel(snapshot, levelNumber, now)]
      .sort((left, right) => left.levelNumber - right.levelNumber)
      .slice(-PANGE_SAVED_LEVEL_LIMIT);
    next.currentActiveLevel = levelNumber;
    next.consecutiveFailures = 0;
    next.mode = 'experimenting';
    next.activeExperiment = null;
    next.bestUploadHourIST = snapshot.uploadHourIST ?? next.bestUploadHourIST ?? null;
    next.lastCheckpointSummary = `Video ${snapshot.videoId} beat both level ${baseline?.levelNumber ?? 0} benchmarks; promoted to level ${levelNumber}.`;
    return { state: next, promoted: true, locked: false, beatsBenchmark: true };
  }

  if (next.activeExperiment && snapshot.activeExperimentId === next.activeExperiment.experimentId) {
    next.consecutiveFailures = Number(next.consecutiveFailures ?? 0) + 1;
    if (next.consecutiveFailures >= 3 && next.savedLevels?.length) {
      const highestLevel = [...next.savedLevels].sort((left, right) => right.levelNumber - left.levelNumber)[0];
      next.currentActiveLevel = highestLevel.levelNumber;
      next.mode = 'locked_ecosystem';
      next.activeExperiment = null;
      next.lockedAt = now;
      next.lastLockEvaluationAt = now;
      next.lastCheckpointSummary = `Three experiments underperformed; locked to saved level ${highestLevel.levelNumber}.`;
      return { state: next, promoted: false, locked: true, beatsBenchmark: false };
    }
  }
  next.lastCheckpointSummary = `Video ${snapshot.videoId} did not beat both saved level ${baseline?.levelNumber ?? 0} benchmarks.`;
  return { state: next, promoted: false, locked: false, beatsBenchmark: false };
}

export function evaluatePangeLockedReevaluation(
  state,
  snapshots,
  now = new Date(),
  plateauThresholdPct = DEFAULT_PLATEAU_THRESHOLD_PCT,
) {
  const next = structuredClone(state);
  if (next.mode !== 'locked_ecosystem' || !next.lockedAt) {
    return { state: next, evaluated: false, unlocked: false, reason: 'not-locked' };
  }
  const lastEvaluation = next.lastLockEvaluationAt ?? next.lockedAt;
  if (now.getTime() - new Date(lastEvaluation).getTime() < 7 * 24 * 60 * 60 * 1000) {
    return { state: next, evaluated: false, unlocked: false, reason: 'seven-days-not-elapsed' };
  }
  const eligible = snapshots.filter((snapshot) => (
    snapshot.isTracked
    && snapshot.views7d !== null
    && new Date(snapshot.publishedAt).getTime() >= new Date(next.lockedAt).getTime()
  ));
  if (!eligible.length) {
    next.lastLockEvaluationAt = now;
    next.lastCheckpointSummary = 'Seven-day ecosystem check deferred; no locked-period video has a complete 7-day snapshot yet.';
    return { state: next, evaluated: true, unlocked: false, reason: 'no-matured-snapshot' };
  }
  const level = getWinningLevel(next);
  const avgViews7d = average(eligible, (snapshot) => Number(snapshot.views7d));
  const avgRetentionPct = average(eligible, (snapshot) => Number(snapshot.avgViewPercentage));
  const expectedViews7d = Number(level?.avgViews24h ?? 0) * 7;
  const growthPct = expectedViews7d > 0
    ? ((avgViews7d - expectedViews7d) / expectedViews7d) * 100
    : (avgViews7d > 0 ? 100 : 0);
  const retentionSteady = avgRetentionPct === null
    || avgRetentionPct >= Number(level?.avgRetentionPct ?? 0);
  const steadyOrGrowing = growthPct >= Math.abs(plateauThresholdPct) && retentionSteady;
  next.lastLockEvaluationAt = now;
  next.lastCheckpointSummary = `Seven-day review: ${avgViews7d} average views, ${growthPct.toFixed(1)}% vs saved baseline across ${eligible.length} mature videos.`;
  if (!steadyOrGrowing) {
    next.mode = 'experimenting';
    next.activeExperiment = null;
    next.lockedAt = null;
    next.consecutiveFailures = 0;
    next.lastCheckpointSummary += ' Plateau detected; one controlled experiment is unlocked.';
    return { state: next, evaluated: true, unlocked: true, reason: 'plateau', growthPct };
  }
  return { state: next, evaluated: true, unlocked: false, reason: 'steady-or-growing', growthPct };
}

export function applyPangeCheckpoint(state, videoId, checkpoint, metrics, capturedAt = new Date()) {
  const next = structuredClone(state);
  const snapshot = next.videoSnapshots.find((item) => item.videoId === videoId);
  if (!snapshot) return { state: next, updated: false, promoted: false, locked: false };
  snapshot.latestViews = Number(metrics.views ?? snapshot.latestViews ?? 0);
  snapshot.latestMetricsAt = capturedAt;
  snapshot.likes = Number(metrics.likes ?? snapshot.likes ?? 0);
  snapshot.comments = Number(metrics.comments ?? snapshot.comments ?? 0);
  snapshot.shares = Number(metrics.shares ?? snapshot.shares ?? 0);
  snapshot.avgViewDuration = Number(metrics.avgViewDuration ?? snapshot.avgViewDuration ?? 0);
  snapshot.avgViewPercentage = Number(metrics.avgViewPercentage ?? snapshot.avgViewPercentage ?? 0);
  const checkpointField = PANGE_CHECKPOINTS.find((item) => item.hours === checkpoint)?.field;
  if (checkpointField && snapshot[checkpointField] === null) {
    snapshot[checkpointField] = Number(metrics.views ?? 0);
    snapshot.checkpointHours = [...new Set([...(snapshot.checkpointHours ?? []), checkpoint])].sort((a, b) => a - b);
    snapshot.checkpointCapturedAt = {
      ...(snapshot.checkpointCapturedAt ?? {}),
      [checkpointField]: capturedAt,
    };
  }
  snapshot.performanceScore = scorePangeVideo(snapshot);
  if (checkpoint === 24) {
    const result = evaluatePange24hCheckpoint(next, snapshot, capturedAt);
    return { ...result, updated: true };
  }
  if (checkpoint === 168) {
    const result = evaluatePangeLockedReevaluation(next, next.videoSnapshots, capturedAt);
    return { ...result, updated: true, promoted: false, locked: result.state.mode === 'locked_ecosystem' };
  }
  return { state: next, updated: true, promoted: false, locked: false };
}

async function ensurePangeState(channelId) {
  return PangeSystemState.findOneAndUpdate(
    { channelId },
    { $setOnInsert: { channelId } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  ).select(STATE_FIELDS).lean();
}

function compactResearchHistory(videos) {
  return videos.slice(-PANGE_SNAPSHOT_LIMIT).map((video) => ({
    videoId: video.videoId,
    uploadHourIST: video.uploadHourIST,
    titlePattern: video.titlePattern,
    hookStyle: video.hookStyle,
    views1h: video.views1h,
    views3h: video.views3h,
    views6h: video.views6h,
    views12h: video.views12h,
    views24h: video.views24h,
    views7d: video.views7d,
    likes: video.likes,
    comments: video.comments,
    shares: video.shares,
    avgViewDuration: video.avgViewDuration,
    avgViewPercentage: video.avgViewPercentage,
    performanceScore: video.performanceScore,
    tags: (video.tags ?? []).slice(0, 15),
  }));
}

function validateExperiment(proposal) {
  const allowedVariables = new Set([
    'titlePattern',
    'hookStyle',
    'descriptionKeywords',
    'tagSet',
    'uploadHourIST',
  ]);
  if (!proposal || !allowedVariables.has(proposal.variable)) {
    throw new Error('Pange research returned an unsupported experiment variable.');
  }
  if (proposal.variable === 'uploadHourIST'
    && (!Number.isInteger(Number(proposal.candidate)) || Number(proposal.candidate) < 0 || Number(proposal.candidate) > 23)) {
    throw new Error('Pange timing experiment must propose an IST hour from 0 to 23.');
  }
  const candidate = proposal.variable === 'uploadHourIST'
    ? Number(proposal.candidate)
    : proposal.candidate;
  if (candidate === undefined || candidate === null || candidate === '') {
    throw new Error('Pange research returned an empty experiment candidate.');
  }
  return {
    experimentId: randomUUID(),
    variable: proposal.variable,
    hypothesis: String(proposal.hypothesis ?? '').slice(0, 500),
    control: proposal.control ?? null,
    candidate,
    startedAt: new Date(),
    baselineLevel: Number(proposal.baselineLevel ?? 0),
  };
}

function makeStrategy(state, analysis = null) {
  const level = getWinningLevel(state);
  return {
    mode: state.mode,
    activeLevel: state.currentActiveLevel,
    winningSeoConfig: level?.winningSeoConfig ?? DEFAULT_SEO_CONFIG,
    winningHourIST: level?.winningHourIST ?? state.bestUploadHourIST,
    winningHookPattern: level?.winningHookPattern ?? '',
    tagsTemplate: level?.tagsTemplate ?? [],
    activeExperiment: state.mode === 'experimenting' ? state.activeExperiment : null,
    consecutiveFailures: state.consecutiveFailures,
    performanceAnalysis: analysis ? {
      sampleCount: analysis.sampleCount,
      averageViews24h: analysis.averageViews24h,
      averageRetentionPct: analysis.averageRetentionPct,
      bestUploadHourIST: analysis.bestUploadHourIST,
      bestTitlePattern: analysis.bestTitlePattern,
      bestHookStyle: analysis.bestHookStyle,
      bestTags: analysis.bestTags.slice(0, 5),
    } : null,
  };
}

export async function getPangeStrategyForUpload(channelId, { analyze = analyzePangePerformance } = {}) {
  let state = await ensurePangeState(channelId);
  const analysis = analyze(compactResearchHistory(state.videoSnapshots ?? []));
  if (state.mode === 'locked_ecosystem') {
    return makeStrategy(state, analysis);
  }
  if (!state.activeExperiment) {
    try {
      const proposal = await researchPangeExperiment({
        analysis,
        savedLevel: getWinningLevel(state),
        currentLevel: state.currentActiveLevel,
        history: compactResearchHistory(state.videoSnapshots ?? []),
      });
      const activeExperiment = validateExperiment({
        ...proposal,
        baselineLevel: state.currentActiveLevel,
      });
      const updatedState = await PangeSystemState.findOneAndUpdate(
        { channelId, mode: 'experimenting', activeExperiment: null },
        {
          $set: {
            activeExperiment,
            lastResearchAt: new Date(),
            lastResearchError: '',
          },
        },
        { new: true, runValidators: true },
      ).select(STATE_FIELDS).lean();
      state = updatedState ?? await ensurePangeState(channelId);
    } catch (error) {
      const message = String(error.message || error).slice(0, 500);
      console.error(`[pange] Research failed for channel ${channelId}: ${message}`);
      state = await PangeSystemState.findOneAndUpdate(
        { channelId },
        { $set: { lastResearchAt: new Date(), lastResearchError: message } },
        { new: true, runValidators: true },
      ).select(STATE_FIELDS).lean();
    }
  }
  return makeStrategy(state, analysis);
}

export function getPangeScheduledHourFromState(state, fallbackHour = 16) {
  if (!state) return fallbackHour;
  if (state.mode === 'experimenting' && state.activeExperiment?.variable === 'uploadHourIST') {
    const proposedHour = Number(state.activeExperiment.candidate);
    if (Number.isInteger(proposedHour) && proposedHour >= 0 && proposedHour <= 23) {
      return proposedHour;
    }
  }
  return getWinningLevel(state)?.winningHourIST ?? fallbackHour;
}

export async function getPangeScheduledHourIST(channelId, fallbackHour = 16) {
  const state = await PangeSystemState.findOne({ channelId })
    .select('currentActiveLevel savedLevels activeExperiment mode')
    .lean();
  return getPangeScheduledHourFromState(state, fallbackHour);
}

export async function getPangeSystemStatus(channelId) {
  const state = await PangeSystemState.findOne({ channelId })
    .select('currentActiveLevel savedLevels activeExperiment mode lastCheckpointSummary bestUploadHourIST consecutiveFailures lastResearchError')
    .lean();
  return {
    activeLevel: state?.currentActiveLevel ?? 0,
    mode: state?.mode ?? 'experimenting',
    savedLevelsCount: state?.savedLevels?.length ?? 0,
    currentExperiment: state?.activeExperiment ?? null,
    lastCheckpointSummary: state?.lastCheckpointSummary ?? '',
    bestUploadHourIST: state?.bestUploadHourIST ?? null,
    consecutiveFailures: state?.consecutiveFailures ?? 0,
    lastResearchError: state?.lastResearchError || null,
  };
}

export async function recordPangeVideoUpload(channelId, {
  videoId,
  publishedAt = new Date(),
  title,
  hookUsed,
  description,
  tags,
  strategy,
}) {
  const state = await ensurePangeState(channelId);
  if (state.videoSnapshots.some((snapshot) => snapshot.videoId === videoId)) {
    return state;
  }
  const { publishedAtIST, uploadHourIST } = getPangeUploadTime(publishedAt);
  const snapshot = {
    videoId,
    publishedAt,
    publishedAtIST,
    uploadHourIST,
    title: String(title ?? '').slice(0, 100),
    titlePattern: getTitlePattern(title),
    hookUsed: String(hookUsed ?? '').slice(0, 300),
    hookStyle: getHookStyle(hookUsed),
    descriptionTemplate: getDescriptionTemplate(description),
    tags: Array.isArray(tags) ? tags.slice(0, 15) : [],
    isTracked: true,
    activeExperimentId: strategy?.activeExperiment?.experimentId ?? '',
    winningSeoConfig: {
      titlePattern: strategy?.activeExperiment?.variable === 'titlePattern'
        ? strategy.activeExperiment.candidate
        : strategy?.winningSeoConfig?.titlePattern ?? DEFAULT_SEO_CONFIG.titlePattern,
      descriptionTemplate: getDescriptionTemplate(description),
      tagsTemplate: Array.isArray(tags) ? tags.slice(0, 15) : [],
    },
    winningHookPattern: strategy?.activeExperiment?.variable === 'hookStyle'
      ? String(strategy.activeExperiment.candidate)
      : strategy?.winningHookPattern || getHookStyle(hookUsed),
  };
  const snapshots = [...state.videoSnapshots, snapshot].slice(-PANGE_SNAPSHOT_LIMIT);
  return PangeSystemState.findOneAndUpdate(
    { channelId },
    { $set: { videoSnapshots: snapshots } },
    { new: true, runValidators: true },
  ).select(STATE_FIELDS).lean();
}

export async function seedPangeHistoryFromAnalytics(channelId, metrics = []) {
  const selectedMetrics = metrics.slice(-PANGE_SNAPSHOT_LIMIT);
  if (!selectedMetrics.length) return;
  const videoIds = selectedMetrics.map((video) => video.videoId).filter(Boolean);
  const history = await VideoLog.find({ channelId, videoId: { $in: videoIds } })
    .select('videoId title hookUsed tags uploadDate views')
    .lean();
  const historyById = new Map(history.map((video) => [video.videoId, video]));
  const state = await ensurePangeState(channelId);
  const existingIds = new Set(state.videoSnapshots.map((video) => video.videoId));
  const seeded = selectedMetrics
    .filter((metric) => metric.videoId && !existingIds.has(metric.videoId))
    .map((metric) => {
      const record = historyById.get(metric.videoId);
      const publishedAt = metric.uploadDate ?? record?.uploadDate ?? null;
      const { publishedAtIST, uploadHourIST } = publishedAt
        ? getPangeUploadTime(new Date(publishedAt))
        : { publishedAtIST: '', uploadHourIST: null };
      return {
        videoId: metric.videoId,
        publishedAt,
        publishedAtIST,
        uploadHourIST,
        title: String(metric.title ?? record?.title ?? '').slice(0, 100),
        titlePattern: getTitlePattern(metric.title ?? record?.title),
        hookUsed: String(record?.hookUsed ?? '').slice(0, 300),
        hookStyle: getHookStyle(record?.hookUsed),
        descriptionTemplate: '',
        tags: Array.isArray(record?.tags) ? record.tags.slice(0, 15) : [],
        latestViews: Number(metric.views ?? record?.views ?? 0),
        avgViewDuration: Number(metric.averageViewDuration ?? 0),
        avgViewPercentage: Number(metric.averageViewPercentage ?? 0),
        performanceScore: scorePangeVideo({
          latestViews: metric.views ?? record?.views ?? 0,
          avgViewPercentage: metric.averageViewPercentage ?? 0,
        }),
        isTracked: false,
      };
    });
  if (!seeded.length) return;
  const videoSnapshots = [...state.videoSnapshots, ...seeded].slice(-PANGE_SNAPSHOT_LIMIT);
  await PangeSystemState.updateOne({ channelId }, { $set: { videoSnapshots } }, { runValidators: true });
}

function isCheckpointDue(snapshot, checkpointHours, now) {
  if (!snapshot.isTracked || snapshot.checkpointHours?.includes(checkpointHours)) return false;
  const publishedAt = snapshot.publishedAt ? new Date(snapshot.publishedAt).getTime() : NaN;
  return Number.isFinite(publishedAt) && now.getTime() - publishedAt >= checkpointHours * 60 * 60 * 1000;
}

export async function runPangeCheckpointScan({
  now = new Date(),
  fetchMetrics = fetchPangeCheckpointMetrics,
  plateauThresholdPct = DEFAULT_PLATEAU_THRESHOLD_PCT,
} = {}) {
  const heapUsed = process.memoryUsage().heapUsed;
  if (heapUsed >= PANGE_MAX_HEAP_BYTES) {
    console.warn(`[pange] Checkpoint scan deferred; Node heap is ${(heapUsed / 1024 / 1024).toFixed(1)} MB.`);
    return { channelsScanned: 0, videosChecked: 0, skippedChannels: 0, deferred: true, reason: 'heap-pressure' };
  }
  const activeLease = await AutomationLock.findOne({ leaseUntil: { $gt: now } })
    .select('channelId')
    .lean();
  if (activeLease) {
    console.info(`[pange] Checkpoint scan deferred; channel ${activeLease.channelId} has an active publishing lease.`);
    return { channelsScanned: 0, videosChecked: 0, skippedChannels: 1, deferred: true, reason: 'active-publish-lease' };
  }
  const channelIds = await YouTubeCredential.distinct('channelId');
  const result = { channelsScanned: 0, videosChecked: 0, skippedChannels: 0 };
  for (const channelId of channelIds) {
    let state = await ensurePangeState(channelId);
    const scanCutoff = new Date(now.getTime() - PANGE_SCAN_INTERVAL_MS);
    const claimed = await PangeSystemState.findOneAndUpdate(
      {
        channelId,
        $or: [
          { lastScanAt: null },
          { lastScanAt: { $exists: false } },
          { lastScanAt: { $lte: scanCutoff } },
        ],
      },
      { $set: { lastScanAt: now } },
      { new: true, runValidators: true },
    ).select(STATE_FIELDS).lean();
    if (!claimed) {
      result.skippedChannels += 1;
      continue;
    }
    state = claimed;
    result.channelsScanned += 1;
    const candidates = state.videoSnapshots
      .filter((snapshot) => snapshot.isTracked)
      .slice(-15);
    const dueVideos = candidates.filter((snapshot) =>
      PANGE_CHECKPOINTS.some(({ hours }) => isCheckpointDue(snapshot, hours, now)),
    );
    if (!dueVideos.length) {
      await PangeSystemState.updateOne(
        { channelId },
        { $set: { lastCheckpointSummary: 'Checkpoint scan completed; no video checkpoint was due.' } },
      );
      continue;
    }
    try {
      const metrics = await fetchMetrics(channelId, dueVideos.map(({ videoId }) => videoId).slice(0, 15));
      const metricsById = metrics instanceof Map
        ? metrics
        : new Map((metrics ?? []).map((metric) => [metric.videoId, metric]));
      let updatedState = state;
      for (const snapshot of dueVideos) {
        const videoMetrics = metricsById.get(snapshot.videoId);
        if (!videoMetrics) continue;
        const checkpoints = PANGE_CHECKPOINTS
          .filter(({ hours }) => isCheckpointDue(snapshot, hours, now))
          .map(({ hours }) => hours);
        for (const checkpoint of checkpoints) {
          const checkpointResult = applyPangeCheckpoint(
            updatedState,
            snapshot.videoId,
            checkpoint,
            videoMetrics,
            now,
          );
          updatedState = checkpointResult.state;
          if (checkpointResult.evaluated && updatedState.mode === 'locked_ecosystem') {
            updatedState = evaluatePangeLockedReevaluation(
              updatedState,
              updatedState.videoSnapshots,
              now,
              plateauThresholdPct,
            ).state;
          }
        }
        result.videosChecked += 1;
      }
      const analysis = analyzePangePerformance(updatedState.videoSnapshots);
      updatedState.bestUploadHourIST = analysis.bestUploadHourIST ?? updatedState.bestUploadHourIST;
      updatedState.videoSnapshots = updatedState.videoSnapshots.slice(-PANGE_SNAPSHOT_LIMIT);
      updatedState.savedLevels = updatedState.savedLevels.slice(-PANGE_SAVED_LEVEL_LIMIT);
      await PangeSystemState.updateOne(
        { channelId },
        {
          $set: {
            videoSnapshots: updatedState.videoSnapshots,
            savedLevels: updatedState.savedLevels,
            currentActiveLevel: updatedState.currentActiveLevel,
            activeExperiment: updatedState.activeExperiment,
            consecutiveFailures: updatedState.consecutiveFailures,
            mode: updatedState.mode,
            lockedAt: updatedState.lockedAt,
            lastLockEvaluationAt: updatedState.lastLockEvaluationAt,
            lastCheckpointSummary: updatedState.lastCheckpointSummary,
            bestUploadHourIST: updatedState.bestUploadHourIST,
          },
        },
        { runValidators: true },
      );
    } catch (error) {
      const message = String(error.message || error).slice(0, 500);
      console.error(`[pange] Checkpoint scan failed for channel ${channelId}: ${message}`);
      await PangeSystemState.updateOne(
        { channelId },
        { $set: { lastCheckpointSummary: `Checkpoint scan failed: ${message}` } },
      );
    }
  }
  return result;
}
