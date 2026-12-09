import { diagnoseChannelPerformance } from './geminiService.js';
import VideoLog from '../models/VideoLog.js';
import { fetchRecentVideoPerformance } from './youtubeService.js';
import {
  getPangeStrategyForUpload,
  seedPangeHistoryFromAnalytics,
} from './pangeSystemService.js';

const DIAGNOSIS_FIELDS = ['diagnosis', 'hookAngle', 'visualMood', 'pacing', 'experimentNote'];
const WINNER_LIMIT = 5;

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'but', 'for', 'from', 'how', 'in', 'is', 'it', 'ka', 'ke',
  'ki', 'ko', 'mein', 'me', 'of', 'or', 'the', 'to', 'why', 'with', 'yeh', 'ye', 'hai',
  'hain', 'kya', 'kyun', 'kaise', 'se', 'aur', 'ek', 'jo', 'par', 'jab', 'log',
]);

function getSavedMetrics(memory) {
  if (!Array.isArray(memory.recentVideoMetrics) || memory.recentVideoMetrics.length === 0) {
    return null;
  }
  return memory.recentVideoMetrics.map((video) => ({
    videoId: video.videoId,
    title: video.title,
    uploadDate: video.uploadDate,
    views: video.views,
    averageViewDuration: video.averageViewDuration,
    averageViewPercentage: video.averageViewPercentage,
  }));
}

function getSavedDiagnosis(memory) {
  const diagnosis = memory.brainDiagnosis;
  if (
    !diagnosis ||
    DIAGNOSIS_FIELDS.some((field) => typeof diagnosis[field] !== 'string' || !diagnosis[field].trim())
  ) {
    return null;
  }
  return Object.fromEntries(DIAGNOSIS_FIELDS.map((field) => [field, diagnosis[field].trim()]));
}

function scoreVideoMetrics(metrics) {
  const maxViews = Math.max(0, ...metrics.map((video) => Number(video.views) || 0));
  const maxDuration = Math.max(0, ...metrics.map((video) => Number(video.averageViewDuration) || 0));
  const maxPercentage = Math.max(0, ...metrics.map((video) => Number(video.averageViewPercentage) || 0));
  return metrics
    .map((video) => ({
      ...video,
      score: (maxViews ? (Number(video.views) || 0) / maxViews : 0) * 0.5
        + (maxPercentage ? (Number(video.averageViewPercentage) || 0) / maxPercentage : 0) * 0.3
        + (maxDuration ? (Number(video.averageViewDuration) || 0) / maxDuration : 0) * 0.2,
    }))
    .filter((video) => video.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, WINNER_LIMIT);
}

function cleanInsight(value) {
  return String(value ?? '')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function getHookPattern(hook) {
  const example = cleanInsight(hook).split(/(?<=[.!?।])\s+/u)[0].slice(0, 120);
  if (!example) return '';
  const normalized = example.toLocaleLowerCase();
  const pattern = /^(kya|kyun|kaise|what|why|how)\b/u.test(normalized)
    ? 'Curiosity question'
    : /\b(stop|never|avoid|mat|ruk|kabhi nahi)\b/u.test(normalized)
      ? 'Contrarian warning'
      : /\b(but|lekin|jabki|instead|however)\b/u.test(normalized)
        ? 'Expectation reversal'
        : 'Counter-intuitive claim';
  return `${pattern}: ${example}`;
}

function buildWinningInsights(performers, contexts) {
  const contextById = new Map(contexts.map((context) => [context.videoId, context]));
  const winningTopics = [];
  const winningHookPatterns = [];
  const keywordCounts = new Map();

  for (const performer of performers) {
    const context = contextById.get(performer.videoId);
    const title = cleanInsight(context?.title || performer.title);
    const topic = title.replace(/\s+#shorts$/iu, '').trim();
    if (topic && !winningTopics.includes(topic)) winningTopics.push(topic);

    const pattern = getHookPattern(context?.hookUsed);
    if (pattern && !winningHookPatterns.includes(pattern)) winningHookPatterns.push(pattern);

    for (const tag of context?.tags ?? []) {
      const keyword = cleanInsight(tag).toLocaleLowerCase();
      if (keyword && keyword.length <= 60) {
        keywordCounts.set(keyword, (keywordCounts.get(keyword) ?? 0) + 1);
      }
    }

    if (!context?.tags?.length) {
      for (const word of `${topic} ${context?.hookUsed ?? ''}`.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u)) {
        if (word.length >= 3 && !STOP_WORDS.has(word)) {
          keywordCounts.set(word, (keywordCounts.get(word) ?? 0) + 1);
        }
      }
    }
  }

  const topKeywords = [...keywordCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([keyword]) => keyword);
  return { winningTopics, winningHookPatterns, topKeywords };
}

async function fetchWinnerContexts(channelId, videoIds) {
  if (!videoIds.length) return [];
  return VideoLog.find(
    { channelId, videoId: { $in: videoIds } },
    { videoId: 1, title: 1, hookUsed: 1, tags: 1, _id: 0 },
  ).lean();
}

export async function refreshChannelBrain(
  memory,
  channelId,
  {
    fetchMetrics = fetchRecentVideoPerformance,
    diagnose = diagnoseChannelPerformance,
    fetchVideoContexts = fetchWinnerContexts,
    seedPangeHistory = seedPangeHistoryFromAnalytics,
    getPangeStrategy = getPangeStrategyForUpload,
  } = {},
) {
  const warnings = [];
  let metricsRefreshed = false;
  let recentVideoMetrics;
  try {
    recentVideoMetrics = await fetchMetrics(channelId);
    metricsRefreshed = true;
  } catch (error) {
    recentVideoMetrics = getSavedMetrics(memory);
    if (!recentVideoMetrics) throw error;
    const warning = 'YouTube Analytics did not refresh; the last saved real metrics were used.';
    warnings.push(warning);
    console.warn(`[brain] ${warning}`, error);
  }

  let diagnosisRefreshed = false;
  let diagnosis;
  try {
    diagnosis = await diagnose(recentVideoMetrics);
    diagnosisRefreshed = true;
  } catch (error) {
    diagnosis = getSavedDiagnosis(memory);
    if (!diagnosis) throw error;
    const warning = 'Gemini diagnosis was unavailable; the last saved diagnosis was used.';
    warnings.push(warning);
    console.warn(`[brain] ${warning}`, error);
  }

  const generatedAt = new Date();

  if (metricsRefreshed) {
    memory.recentVideoMetrics = recentVideoMetrics;
  }
  if (diagnosisRefreshed) {
    memory.brainDiagnosis = { ...diagnosis, generatedAt };
    memory.experimentNotes = [...(memory.experimentNotes ?? []), {
      hookAngle: diagnosis.hookAngle,
      visualMood: diagnosis.visualMood,
      pacing: diagnosis.pacing,
      note: diagnosis.experimentNote,
      basedOnVideoIds: recentVideoMetrics.map(({ videoId }) => videoId),
      createdAt: generatedAt,
    }].slice(-20);
  }

  if (metricsRefreshed) {
    const performers = scoreVideoMetrics(recentVideoMetrics);
    let contexts = [];
    try {
      contexts = await fetchVideoContexts(channelId, performers.map(({ videoId }) => videoId));
    } catch (error) {
      console.warn('[brain] Could not load winner titles, hooks, and tags; analytics titles will be used.', error);
    }
    const insights = buildWinningInsights(performers, contexts);
    memory.winningTopics = insights.winningTopics;
    memory.winningHookPatterns = insights.winningHookPatterns;
    memory.topKeywords = insights.topKeywords;
  }

  if (metricsRefreshed || diagnosisRefreshed) {
    await memory.save();
  }

  let pangeSystem;
  try {
    await seedPangeHistory(channelId, recentVideoMetrics);
    pangeSystem = await getPangeStrategy(channelId);
  } catch (error) {
    console.error(`[pange] Could not load channel growth strategy for ${channelId}:`, error);
    warnings.push('Pange strategy was unavailable; the existing channel SEO learning was used.');
  }

  return {
    recentVideoMetrics,
    learning: {
      ...diagnosis,
      winningTopics: memory.winningTopics ?? [],
      winningHookPatterns: memory.winningHookPatterns ?? [],
      topKeywords: memory.topKeywords ?? [],
      ...(pangeSystem ? { pangeSystem } : {}),
    },
    ...(warnings.length ? { learningWarning: warnings.join(' ') } : {}),
  };
}
