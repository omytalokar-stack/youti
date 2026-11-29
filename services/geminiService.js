import { GoogleGenAI, Type } from '@google/genai';
import {
  getGeminiErrorStatus,
  removeUndefinedConfigValues,
  runGeminiWithFallback,
} from './geminiApiKeys.js';
import {
  formatRecentVideoTopics,
  countSpokenWords,
  generateFallbackShort,
  selectTopicDirection,
} from './scriptService.js';
import { normalizeSeoMetadata } from './seoMetadata.js';

const SCRIPT_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const CHAT_MODELS = SCRIPT_MODELS;
const SCRIPT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    hook: { type: Type.STRING },
    script: { type: Type.STRING },
    title: { type: Type.STRING },
    description: { type: Type.STRING },
    tags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      minItems: '12',
      maxItems: '15',
    },
    subtitleBeats: {
      type: Type.ARRAY,
      minItems: '1',
      maxItems: '30',
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          text: { type: Type.STRING },
          highlightedWord: { type: Type.STRING },
        },
        required: ['start', 'end', 'text', 'highlightedWord'],
        maxProperties: '4',
      },
    },
  },
  required: ['hook', 'script', 'title', 'description', 'tags', 'subtitleBeats'],
  maxProperties: '6',
};
const DIAGNOSIS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    diagnosis: { type: Type.STRING },
    hookAngle: { type: Type.STRING },
    visualMood: { type: Type.STRING },
    pacing: { type: Type.STRING },
    experimentNote: { type: Type.STRING },
  },
  required: ['diagnosis', 'hookAngle', 'visualMood', 'pacing', 'experimentNote'],
  maxProperties: '5',
};

const META_INSTRUCTION_LINE = /^\s*(?:(?:system|voiceover|narration|script|tts)\s+)?(?:instructions?\s*:|(?:do not|don't)\s+(?:translate|add|omit|read|repeat|say|include)\b|read\s+(?:this|the following)\b|say\s+exactly\b|return\s+only\b)/i;
const SCRIPT_LABEL = /^\s*(?:system instructions?|hook|narration|voiceover|voice-over|script|spoken text|dialogue|tts|output)\s*:\s*/i;

export function sanitizeSpokenText(text) {
  if (typeof text !== 'string') {
    return '';
  }

  let unbracketedText = text;
  while (true) {
    const nextText = unbracketedText.replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/gs, ' ');
    if (nextText === unbracketedText) {
      break;
    }
    unbracketedText = nextText;
  }

  const sanitized = unbracketedText.split(/\r?\n/)
    .map((line) => line
      .replace(/[\[\](){}]/g, ' ')
      .replace(/["“”‘’«»]/g, '')
      .replace(/(^|[\s([{])'|'(?=$|[\s,.;!?।)}\]])/g, '$1')
      .replace(/\bdo not translate,\s*add,\s*or omit words\b[.!?]?/gi, ' ')
      .replace(SCRIPT_LABEL, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter((line) => !META_INSTRUCTION_LINE.test(line))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;!?।])/g, '$1')
    .trim();

  return sanitized;
}

export function selectContentStrategy(learning, random = Math.random) {
  const winningTopics = Array.isArray(learning?.winningTopics)
    ? learning.winningTopics.filter((topic) => typeof topic === 'string' && topic.trim())
    : [];
  const winningHookPatterns = Array.isArray(learning?.winningHookPatterns)
    ? learning.winningHookPatterns.filter((pattern) => typeof pattern === 'string' && pattern.trim())
    : [];
  const topKeywords = Array.isArray(learning?.topKeywords)
    ? learning.topKeywords.filter((keyword) => typeof keyword === 'string' && keyword.trim())
    : [];
  if (!winningTopics.length || random() >= 0.7) {
    return { type: 'explore', winningTopics, winningHookPatterns, topKeywords };
  }
  const topicIndex = Math.floor(random() * winningTopics.length);
  return {
    type: 'winner',
    topic: winningTopics[topicIndex],
    hookPattern: winningHookPatterns.length
      ? winningHookPatterns[Math.floor(random() * winningHookPatterns.length)]
      : '',
    keywords: topKeywords,
    winningTopics,
    winningHookPatterns,
    topKeywords,
  };
}

async function generateContent(contents, config, models) {
  try {
    const { model, value: response } = await runGeminiWithFallback({
      models,
      invoke: ({ apiKey, model: requestedModel }) => {
        const client = new GoogleGenAI({
          apiKey,
          httpOptions: {
            timeout: 10000,
            retryOptions: { attempts: 1 },
          },
        });
        const requestConfig = removeUndefinedConfigValues(config);
        return client.models.generateContent(removeUndefinedConfigValues({
          model: requestedModel,
          contents,
          ...(requestConfig === undefined ? {} : { config: requestConfig }),
        }));
      },
    });
    return { model, response };
  } catch (error) {
    const status = getGeminiErrorStatus(error);
    if (![400, 404, 429, 503, 504].includes(status)) throw error;

    const message = status === 429
      ? 'Gemini request limit reached. Check the API quota or try again shortly.'
      : status === 400 || status === 404
        ? 'Gemini rejected the configured text model or request. Check that the model is available for this API key.'
        : 'Gemini is temporarily unavailable. Please try again shortly.';
    throw Object.assign(new Error(message, { cause: error }), {
      statusCode: status === 400 || status === 404 ? 502 : status,
      publicMessage: message,
    });
  }
}

function hasSeamlessLoop(script) {
  const sentences = script.match(/[^.!?।]+[.!?।]?/gu)?.map((sentence) => sentence.trim()).filter(Boolean) ?? [];
  if (sentences.length < 2) return false;
  const normalize = (sentence) =>
    sentence.replace(/[.!?।]+$/u, '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
  return normalize(sentences[0]) === normalize(sentences[sentences.length - 1]);
}

export async function diagnoseChannelPerformance(recentVideoMetrics) {
  if (!Array.isArray(recentVideoMetrics) || recentVideoMetrics.length > 10) {
    throw new Error('Channel brain analysis requires at most 10 recent video metric records.');
  }
  const performanceData = recentVideoMetrics.length
    ? recentVideoMetrics.map((video) => ({
        videoId: video.videoId,
        title: video.title,
        uploadDate: video.uploadDate,
        views: video.views,
        averageViewDuration: video.averageViewDuration,
        averageViewPercentage: video.averageViewPercentage,
      }))
    : 'No uploaded-video analytics are available yet.';
  const { response } = await generateContent(
    `Analyze the channel's latest video performance metrics and return only JSON with exactly these string fields: {"diagnosis":"...","hookAngle":"...","visualMood":"...","pacing":"...","experimentNote":"..."}. Identify evidence-backed patterns, especially videos below 50 views. Treat low view counts as hypotheses rather than proof of a cause; never invent metrics or claim causation. If data is empty, clearly say there is not enough evidence and recommend a small test rather than fabricating a diagnosis. Keep each field under 500 characters.\n\nMetrics: ${JSON.stringify(performanceData)}`,
    {
      systemInstruction: 'You are a cautious YouTube Shorts analytics coach. Use only the metrics provided. Recommend one measurable next-video experiment that changes hook angle, visual mood, and pacing without promising reach.',
      responseMimeType: 'application/json',
      responseSchema: DIAGNOSIS_RESPONSE_SCHEMA,
      temperature: 0.2,
    },
    CHAT_MODELS,
  );
  const text = response.text?.trim();
  if (!text) throw new Error('Gemini returned an empty channel brain diagnosis.');
  let diagnosis;
  try {
    diagnosis = JSON.parse(text);
  } catch (error) {
    throw new Error('Gemini returned invalid channel brain diagnosis JSON.', { cause: error });
  }
  const requiredFields = ['diagnosis', 'hookAngle', 'visualMood', 'pacing', 'experimentNote'];
  if (
    !diagnosis ||
    typeof diagnosis !== 'object' ||
    requiredFields.some((field) =>
      typeof diagnosis[field] !== 'string' ||
      !diagnosis[field].trim() ||
      diagnosis[field].length > 500,
    )
  ) {
    throw new Error('Gemini channel brain diagnosis did not match the required format.');
  }
  return Object.fromEntries(requiredFields.map((field) => [field, diagnosis[field].trim()]));
}

async function generateAutomatedShortFromGemini(channelMemory, channelContext, recentVideos, learning) {
  const mistakes = channelMemory.selfCorrectionMode
    ? (channelMemory.mistakeLogs ?? []).slice(-5)
    : [];
  const tactics = channelMemory.provenTactics ?? [];
  const topicDirection = selectTopicDirection();
  const contentStrategy = selectContentStrategy(learning);
  const recentTopics = formatRecentVideoTopics(recentVideos);
  const systemInstruction = [
    'You are Dimag AI, a YouTube Shorts writing assistant.',
    'Create an original short-form video concept and return only valid JSON with exactly these fields:',
    '{"hook":"string","script":"string","title":"string","description":"string","tags":["string"],"subtitleBeats":[{"start":0,"end":2,"text":"spoken phrase","highlightedWord":"word"}]}.',
    'Follow the supplied response schema exactly; do not add fields or wrap the JSON in markdown.',
    'CHANNEL SEO IDENTITY (stay inside this audience cluster): Dark Psychology, Human Behavior, Chanakya Niti, and Success Mindset, explained in natural Hindi/Hinglish. Do not jump to unrelated space, animal, general science, or random history niches. Choose one specific, reliable angle within the identity and do not invent facts.',
    `TOPIC DIRECTION: Use "${topicDirection.category}" and explore "${topicDirection.subNiche}" only when it fits the channel identity.`,
    'Generate an engaging, fast-paced Hindi/Hinglish script of EXACTLY 56 to 64 words (target 19 to 23 seconds at normal TTS speed). Count only spoken words in script.',
    'Structure the script into 3 clear spoken segments: Part 1, a sharp pattern-interrupt hook in the first 0-2 seconds (~5 words); Part 2, the core mystery or scientific explanation; Part 3, a surprising payoff that transitions naturally into the exact opening sentence repeated verbatim as the final sentence. Keep the existing warm, curious, emotionally engaging storytelling tone.',
    'Write only natural spoken Hindi or Hinglish in script and subtitleBeats. Never include segment labels, quotation marks, stage directions, bracketed text, or instructions in spoken text.',
    'Split the exact spoken script into sequential subtitleBeats. Timestamps are seconds from the start, each beat is 1-4 seconds, text must match the spoken script exactly, and the final beat must end between 18 and 24 seconds. Highlight one important word per beat.',
    'SEO METADATA: Title must be under 55 characters including #Shorts, have a curiosity gap, include 1-2 relevant high-search Hindi/Hinglish keywords, and avoid spammy symbols. Description must have exactly five non-empty lines: first two lines contain searchable topic/niche keywords; next two lines are a concise story summary; final line is exactly "#Shorts #PsychologyFacts #HindiFacts #Mindset #ChanakyaNiti". Generate 12-15 distinct high-intent long-tail and broad Hindi/Hinglish search tags; avoid duplicates and keep all tags under 500 characters total.',
    `CHANNEL CONTEXT:\nChannel title: ${channelContext.title || 'Not provided'}\nChannel description: ${(channelContext.description || 'Not provided').slice(0, 2000)}\nCreate content relevant to this channel. Do not invent facts about the channel.`,
    `RECENTLY PUBLISHED VIDEO HISTORY:\n${recentTopics}\nYou must NEVER repeat or closely mimic any of these recently published topics. Generate an entirely fresh, unique mind-blowing fact.`,
    'Do not invent performance data or claim that a concept is guaranteed to succeed.',
    learning
      ? `CHANNEL PERFORMANCE DIAGNOSIS (use as a testable direction, not a guarantee):\n${JSON.stringify(learning)}`
      : 'No channel performance diagnosis is available; do not invent one.',
    contentStrategy.type === 'winner'
      ? `WINNER-LED VIDEO (70% training path): Build on this proven topic without copying its script: "${contentStrategy.topic}". Use these proven hook patterns as inspiration, not verbatim text: ${contentStrategy.hookPattern || 'none recorded'}. Prioritize these proven search keywords: ${contentStrategy.keywords.join(', ') || 'none recorded'}.`
      : `EXPLORATION VIDEO (30% training path): Test a fresh hook and a new sub-angle inside the locked channel SEO identity. Do not reuse these winning topics: ${contentStrategy.winningTopics.join('; ') || 'none recorded'}.`,
    'PROVEN TACTICS (use as guidance):',
    tactics.length
      ? tactics.map(({ title, impact, description }) => `- ${title} (${impact}): ${description}`).join('\n')
      : '- No proven tactics have been recorded.',
    'NEGATIVE CONSTRAINTS:',
    mistakes.length
      ? mistakes.map(({ issue, ruleUpdated, retentionDropAt }) =>
          `- DO NOT REPEAT: ${issue}. Rule: ${ruleUpdated}${retentionDropAt ? ` (retention drop: ${retentionDropAt})` : ''}`,
        ).join('\n')
      : '- No prior mistakes have been recorded.',
  ].join('\n\n');

  const { response } = await generateContent(
    'Generate one engaging, original YouTube Short using the channel memory and constraints above.',
    {
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: SCRIPT_RESPONSE_SCHEMA,
      temperature: 0.9,
    },
    SCRIPT_MODELS,
  );
  if (!response.text) {
    throw new Error('Gemini returned an empty response.');
  }

  let generated;
  try {
    generated = JSON.parse(response.text);
  } catch (error) {
    throw new Error('Gemini returned invalid JSON.', { cause: error });
  }

  const requiredStrings = ['hook', 'script', 'title', 'description'];
  const script = sanitizeSpokenText(generated?.script);
  const subtitleBeats = Array.isArray(generated?.subtitleBeats)
    ? generated.subtitleBeats.map((beat) => ({
        ...beat,
        text: sanitizeSpokenText(beat?.text),
        highlightedWord: sanitizeSpokenText(beat?.highlightedWord),
      }))
    : generated?.subtitleBeats;
  const spokenWordCount = countSpokenWords(script);
  const subtitleScript = Array.isArray(subtitleBeats) &&
    subtitleBeats.every((beat) => typeof beat?.text === 'string')
    ? subtitleBeats.map((beat) => beat.text).join(' ').replace(/\s+/g, ' ').trim()
    : '';
  if (
    !generated ||
    typeof generated !== 'object' ||
    requiredStrings.some((field) => typeof generated[field] !== 'string') ||
    !script ||
    spokenWordCount < 56 ||
    spokenWordCount > 64 ||
    !hasSeamlessLoop(script) ||
    subtitleScript !== script ||
    !Array.isArray(generated.tags) ||
    generated.tags.length < 12 ||
    generated.tags.length > 15 ||
    generated.tags.some((tag) => typeof tag !== 'string' || !tag.trim()) ||
    !generated.title.trim() ||
    !generated.description.trim() ||
    !Array.isArray(subtitleBeats) ||
    subtitleBeats.length === 0 ||
    subtitleBeats.some((beat, index) =>
      !beat ||
      typeof beat.start !== 'number' ||
      typeof beat.end !== 'number' ||
      beat.start < 0 ||
      beat.end <= beat.start ||
      beat.end > 24 ||
      (index === 0 && (beat.start !== 0 || beat.end > 2)) ||
      (index > 0 && beat.end - beat.start < 1) ||
      (index > 0 && beat.start < subtitleBeats[index - 1].end) ||
      typeof beat.text !== 'string' ||
      !beat.text.trim() ||
      typeof beat.highlightedWord !== 'string' ||
      !beat.highlightedWord.trim(),
    )
  ) {
    throw new Error('Gemini response did not match the required video format.');
  }
  const finalBeatEnd = subtitleBeats[subtitleBeats.length - 1].end;
  if (finalBeatEnd < 18 || finalBeatEnd > 24) {
    throw new Error('Gemini subtitle timing did not span the required 18-24 seconds.');
  }

  const seo = normalizeSeoMetadata({
    title: generated.title,
    description: generated.description,
    tags: generated.tags,
    script,
  });
  return {
    hook: generated.hook,
    script,
    title: seo.title,
    description: seo.description,
    tags: seo.tags,
    subtitleBeats,
  };
}

export async function generateAutomatedShort(channelMemory, channelContext = {}, recentVideos = [], learning = null) {
  try {
    return await generateAutomatedShortFromGemini(
      channelMemory,
      channelContext,
      Array.isArray(recentVideos) ? recentVideos : [],
      learning,
    );
  } catch (error) {
    console.warn(`[script] Gemini generation failed; using an unused fallback script: ${error.message}`);
    return normalizeSeoMetadata(await generateFallbackShort(channelMemory));
  }
}

export async function generateChatResponse(prompt) {
  const { model, response } = await generateContent(
    prompt,
    {
      systemInstruction: 'You are Dimag AI, a helpful YouTube creator assistant. Be clear about uncertainty and never invent channel analytics.',
    },
    CHAT_MODELS,
  );
  if (!response.text) {
    throw new Error('Gemini returned an empty response.');
  }
  return {
    response: response.text,
    model: model === CHAT_MODELS[0] ? 'Gemini 2.5 Flash' : 'Gemini 2.5 Flash-Lite',
  };
}
