import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import VideoLog from '../models/VideoLog.js';

const FALLBACK_SCRIPTS_URL = new URL('../config/fallbackScripts.json', import.meta.url);

export function countSpokenWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export const TOPIC_CATEGORIES = [
  {
    name: 'Space Mysteries',
    subNiches: ['black hole boundaries', 'strange planetary rotations', 'moon and asteroid discoveries'],
  },
  {
    name: 'Human Psychology',
    subNiches: ['memory reconstruction', 'attention and perception', 'sleep and decision-making'],
  },
  {
    name: 'Bizarre Nature & Animals',
    subNiches: ['unusual animal anatomy', 'extreme adaptations', 'unexpected animal behavior'],
  },
  {
    name: 'Unbelievable Science',
    subNiches: ['counterintuitive physics', 'everyday chemistry', 'surprising Earth phenomena'],
  },
  {
    name: 'Ancient History & Secrets',
    subNiches: ['forgotten inventions', 'unexpected historical timelines', 'ancient engineering'],
  },
  {
    name: 'Deep Ocean Facts',
    subNiches: ['life without sunlight', 'deep-sea pressure', 'bioluminescent ecosystems'],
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

export async function generateFallbackShort(channelMemory, random = Math.random) {
  const fallbackScripts = JSON.parse(await readFile(fileURLToPath(FALLBACK_SCRIPTS_URL), 'utf8'));
  if (!Array.isArray(fallbackScripts) || fallbackScripts.length < 20) {
    throw new Error('The fallback script pool must contain at least 20 scripts.');
  }

  const eligibleScripts = fallbackScripts
    .map((fallback, index) => ({ fallback, index, script: makeLoopingScript(fallback.script ?? '') }))
    .filter(({ fallback, script }) =>
      countSpokenWords(script) >= 50 &&
      countSpokenWords(script) <= 70 &&
      typeof fallback?.hook === 'string' &&
      typeof fallback?.title === 'string' &&
      typeof fallback?.description === 'string' &&
      Array.isArray(fallback?.tags),
    );
  if (eligibleScripts.length < 2) {
    throw new Error('At least two valid loopable fallback scripts are required.');
  }
  const previousIndex = channelMemory.lastFallbackScriptIndex;
  const availableScripts = eligibleScripts.filter(({ index }) => index !== previousIndex);
  const selected = availableScripts[Math.floor(random() * availableScripts.length)];
  const { fallback, index: selection, script } = selected;

  channelMemory.lastFallbackScriptIndex = selection;
  await channelMemory.save();
  return { ...fallback, script, subtitleBeats: createSubtitleBeats(script) };
}
