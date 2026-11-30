import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import VideoLog from '../models/VideoLog.js';

const FALLBACK_SCRIPTS_URL = new URL('../config/fallbackScripts.json', import.meta.url);
const FALLBACK_HISTORY_LIMIT = 5;

function normalizeHistoryText(value) {
  return typeof value === 'string'
    ? value.normalize('NFKC').toLowerCase().replace(/#?shorts\b/gu, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    : '';
}

export function countSpokenWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export const TOPIC_CATEGORIES = [
  {
    name: 'Dark Psychology',
    subNiches: ['cognitive biases', 'emotional influence', 'subtle manipulation patterns'],
  },
  {
    name: 'Human Psychology',
    subNiches: ['attention and perception', 'memory and decision-making', 'social behavior'],
  },
  {
    name: 'Chanakya Niti',
    subNiches: ['strategy and diplomacy', 'reading people', 'self-discipline and leadership'],
  },
  {
    name: 'Success Mindset',
    subNiches: ['focus and consistency', 'confidence and boundaries', 'habits behind progress'],
  },
];

export async function fetchRecentVideoTopics(channelId) {
  const videos = await VideoLog.find(
    { channelId, uploadDate: { $ne: null } },
    { title: 1, hookUsed: 1, tags: 1, uploadDate: 1, _id: 0 },
  )
    .sort({ uploadDate: -1 })
    .limit(15)
    .lean();

  return videos.map(({ title, hookUsed, tags }) => ({
    title,
    topic: hookUsed || '',
    tags: tags || [],
  }));
}

export function formatRecentVideoTopics(recentVideos) {
  if (!recentVideos.length) {
    return '- No recently published videos are recorded.';
  }
  return recentVideos.map(({ title, topic, tags }) =>
    `- ${title}${topic ? ` (topic/hook: ${topic})` : ''}${tags?.length ? ` [tags: ${tags.join(', ')}]` : ''}`,
  ).join('\n');
}

export function selectTopicDirection(random = Math.random) {
  const category = TOPIC_CATEGORIES[Math.floor(random() * TOPIC_CATEGORIES.length)];
  const subNiche = category.subNiches[Math.floor(random() * category.subNiches.length)];
  return { category: category.name, subNiche };
}

function createSubtitleBeats(script) {
  const words = script.trim().split(/\s+/);
  const wordsPerBeat = 4;
  const durationSeconds = 18 + ((words.length - 50) / 20) * 6;
  const beatCount = Math.ceil(words.length / wordsPerBeat);

  return Array.from({ length: beatCount }, (_, index) => {
    const beatWords = words.slice(index * wordsPerBeat, (index + 1) * wordsPerBeat);
    const highlightedWord = beatWords[beatWords.length - 1].replace(/[.,!?।]+$/u, '');
    const start = index === 0
      ? 0
      : 2 + ((durationSeconds - 2) * (index - 1)) / (beatCount - 1);
    const end = index === 0
      ? 2
      : 2 + ((durationSeconds - 2) * index) / (beatCount - 1);
    return {
      start,
      end,
      text: beatWords.join(' '),
      highlightedWord,
    };
  });
}

function makeLoopingScript(script) {
  const sentences = script.match(/[^.!?।]+[.!?।]?/gu)?.map((sentence) => sentence.trim()).filter(Boolean) ?? [];
  if (sentences.length < 2) return script.trim();
  return `${sentences.slice(0, -1).join(' ')} ${sentences[0]}`.trim();
}

function isValidFallbackHook(hook) {
  if (typeof hook !== 'string' || Array.from(hook.trim()).length > 24) return false;
  const wordCount = hook.trim().split(/\s+/u).filter(Boolean).length;
  return wordCount >= 3 && wordCount <= 4;
}

export async function generateFallbackShort(channelMemory, random, recentVideos = []) {
  const fallbackScripts = JSON.parse(await readFile(fileURLToPath(FALLBACK_SCRIPTS_URL), 'utf8'));
  if (!Array.isArray(fallbackScripts) || fallbackScripts.length < 20) {
    throw new Error('The fallback script pool must contain at least 20 scripts.');
  }

  const eligibleScripts = fallbackScripts
    .map((fallback, index) => ({ fallback, index, script: makeLoopingScript(fallback.script ?? '') }))
    .filter(({ fallback, script }) =>
      fallback?.channelNiche === 'psychology_hindi' &&
      countSpokenWords(script) >= 58 &&
      countSpokenWords(script) <= 67 &&
      isValidFallbackHook(fallback?.hook) &&
      typeof fallback?.title === 'string' &&
      typeof fallback?.description === 'string' &&
      Array.isArray(fallback?.tags),
    );
  if (eligibleScripts.length < FALLBACK_HISTORY_LIMIT * 2 + 2) {
    throw new Error('At least twelve valid loopable fallback scripts are required for recent-history exclusion.');
  }
  const recentFallbackScripts = Array.isArray(channelMemory.recentFallbackScripts)
    ? channelMemory.recentFallbackScripts.slice(-FALLBACK_HISTORY_LIMIT)
    : [];
  const recentTitles = new Set([
    ...recentFallbackScripts.map(({ title }) => normalizeHistoryText(title)),
    ...(Array.isArray(recentVideos)
      ? recentVideos.slice(0, FALLBACK_HISTORY_LIMIT).map(({ title }) => normalizeHistoryText(title))
      : []),
  ].filter(Boolean));
  const recentScripts = new Set(recentFallbackScripts
    .map(({ script }) => normalizeHistoryText(script))
    .filter(Boolean));
  const previousIndex = channelMemory.lastFallbackScriptIndex;
  const availableScripts = eligibleScripts.filter(({ fallback, index, script }) =>
    index !== previousIndex &&
    !recentTitles.has(normalizeHistoryText(fallback.title)) &&
    !recentScripts.has(normalizeHistoryText(script)),
  );
  if (!availableScripts.length) {
    throw new Error('No unused fallback script remains outside the recent five-video history.');
  }
  const randomValue = typeof random === 'function' ? random() : null;
  const randomIndex = Number.isFinite(randomValue)
    ? Math.max(0, Math.min(availableScripts.length - 1, Math.floor(randomValue * availableScripts.length)))
    : randomInt(availableScripts.length);
  const selected = availableScripts[randomIndex];
  const { fallback, index: selection, script } = selected;

  channelMemory.lastFallbackScriptIndex = selection;
  channelMemory.recentFallbackScripts = [
    ...recentFallbackScripts,
    { title: fallback.title, script },
  ].slice(-FALLBACK_HISTORY_LIMIT);
  await channelMemory.save();
  return {
    hook: fallback.hook,
    title: fallback.title,
    description: fallback.description,
    tags: fallback.tags,
    script,
    subtitleBeats: createSubtitleBeats(script),
  };
}
