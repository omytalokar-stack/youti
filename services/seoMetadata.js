export const CHANNEL_SEO_HASHTAGS = [
  '#Shorts',
  '#PsychologyFacts',
  '#HindiFacts',
  '#Mindset',
  '#ChanakyaNiti',
];

export const DEFAULT_SEO_TAGS = [
  'dark psychology hindi',
  'psychology facts hindi',
  'human behavior hindi',
  'chanakya niti hindi',
  'success mindset hindi',
  'mindset tips hindi',
  'psychology in hindi',
  'dark psychology facts',
  'behavioral psychology hindi',
  'self improvement hindi',
  'decision making psychology',
  'hindi life lessons',
  'human psychology',
  'chanakya wisdom',
  'mindset motivation hindi',
];

const MAX_TITLE_LENGTH = 54;
const MAX_TAG_COUNT = 15;
const MIN_TAG_COUNT = 12;
const MAX_TAG_CHARACTERS = 500;

function clipAtWord(value, maxLength) {
  const characters = Array.from(value);
  if (characters.length <= maxLength) return value;
  const clipped = characters.slice(0, maxLength).join('');
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).trim();
}

export function normalizeShortsTitle(value) {
  const title = String(value ?? '')
    .replace(/#shorts\b/giu, ' ')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/[^\p{L}\p{N}\s?'’\-]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const base = clipAtWord(title || 'Psychology Ka Mind Trap', MAX_TITLE_LENGTH - '#Shorts'.length - 1);
  return `${base} #Shorts`;
}

function normalizeTag(value) {
  return String(value ?? '')
    .replace(/^#+/u, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function normalizeSeoTags(tags) {
  const candidates = [...(Array.isArray(tags) ? tags : []), ...DEFAULT_SEO_TAGS];
  const normalized = [];
  const seen = new Set();
  let totalCharacters = 0;

  for (const candidate of candidates) {
    const tag = clipAtWord(normalizeTag(candidate), 100);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key) || normalized.length >= MAX_TAG_COUNT) continue;
    const tagLengthWithSeparator = tag.length + (normalized.length ? 1 : 0);
    if (totalCharacters + tagLengthWithSeparator > MAX_TAG_CHARACTERS) continue;
    seen.add(key);
    normalized.push(tag);
    totalCharacters += tagLengthWithSeparator;
  }

  if (normalized.length < MIN_TAG_COUNT) {
    throw new Error('YouTube SEO requires at least 12 unique tags within the 500-character limit.');
  }
  return normalized;
}

function removeHashtags(value) {
  return String(value ?? '')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function splitSentences(value) {
  return removeHashtags(value)
    .match(/[^.!?।]+[.!?।]?/gu)
    ?.map((sentence) => sentence.trim())
    .filter(Boolean) ?? [];
}

function fitSummaryLine(value) {
  const line = removeHashtags(value).replace(/\s+/gu, ' ').trim();
  return clipAtWord(line, 220);
}

function getStorySummaryLines(description, script) {
  const descriptionLines = String(description ?? '')
    .split(/\r?\n/u)
    .map((line) => removeHashtags(line))
    .filter(Boolean);
  const structuredSummary = descriptionLines.length >= 4
    ? descriptionLines.slice(2, 4)
    : [];
  const sentences = structuredSummary.length >= 2
    ? structuredSummary
    : splitSentences(description);
  const scriptSentences = splitSentences(script);
  const selected = sentences.length >= 2
    ? sentences.slice(0, 2)
    : scriptSentences.slice(0, 2);

  if (selected.length >= 2) {
    return selected.map(fitSummaryLine);
  }
  const source = selected[0] || String(script ?? '').trim();
  const words = source.split(/\s+/u).filter(Boolean);
  const midpoint = Math.max(1, Math.ceil(words.length / 2));
  return [
    fitSummaryLine(words.slice(0, midpoint).join(' ')),
    fitSummaryLine(words.slice(midpoint).join(' ') || words.slice(0, midpoint).join(' ')),
  ];
}

export function normalizeSeoMetadata(metadata, pangeGuidance = null) {
  let title = normalizeShortsTitle(metadata.title);
  const activeExperiment = pangeGuidance?.activeExperiment;
  const titlePattern = activeExperiment?.variable === 'titlePattern'
    ? activeExperiment.candidate
    : pangeGuidance?.mode === 'locked_ecosystem'
      ? pangeGuidance.winningSeoConfig?.titlePattern
      : null;
  if (titlePattern === 'curiosity-question' && !title.replace(/\s+#Shorts$/u, '').endsWith('?')) {
    title = normalizeShortsTitle(`${title.replace(/\s+#Shorts$/u, '')}?`);
  }
  const lockedTags = pangeGuidance?.mode === 'locked_ecosystem'
    ? pangeGuidance.tagsTemplate
    : [];
  const savedTags = Array.isArray(pangeGuidance?.tagsTemplate) ? pangeGuidance.tagsTemplate : [];
  const experimentTags = activeExperiment?.variable === 'tagSet'
    ? String(activeExperiment.candidate ?? '').split(',').map((tag) => tag.trim())
    : [];
  const tags = normalizeSeoTags(
    lockedTags.length
      ? lockedTags
      : experimentTags.length
        ? experimentTags
        : savedTags.length
          ? savedTags
          : metadata.tags,
  );
  const topicTitle = title.replace(/\s+#Shorts$/u, '');
  const experimentKeywords = activeExperiment?.variable === 'descriptionKeywords'
    ? String(activeExperiment.candidate ?? '').split(/[|,]/u).map((keyword) => keyword.trim()).filter(Boolean)
    : [];
  const savedDescription = pangeGuidance?.mode === 'locked_ecosystem'
    ? pangeGuidance.winningSeoConfig?.descriptionTemplate
    : null;
  const keywordLine = savedDescription
    ? String(savedDescription).replace('{title}', topicTitle).replace('{topic keywords}', tags.slice(0, 4).join(' | '))
    : [...new Set([topicTitle, ...experimentKeywords, ...tags.slice(0, 4)])].join(' | ');
  const summaryLines = getStorySummaryLines(metadata.description, metadata.script);
  return {
    ...metadata,
    title,
    description: [
      keywordLine,
      'Dark Psychology | Human Behavior | Chanakya Niti | Success Mindset Hindi',
      ...summaryLines,
      CHANNEL_SEO_HASHTAGS.join(' '),
    ].join('\n'),
    tags,
  };
}
