import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { GoogleGenAI, Type } from '@google/genai';
import { getGeminiApiKeys, getGeminiErrorStatus, runGeminiWithFallback } from './geminiApiKeys.js';

const WIDTH = 720;
const HEIGHT = 1280;
export const CINEMATIC_FRAME_WIDTH = 792;
export const CINEMATIC_FRAME_HEIGHT = 1408;
const PLAN_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const IMAGE_MODEL = 'gemini-2.5-flash-preview-image';
const IMAGE_PROMPT_SUFFIX = 'Vertical 9:16 composition, photorealistic cinematic art direction, dark moody lighting, rich atmospheric depth, natural film grain, tactile realistic detail, subject framed safely for a mobile screen, no text, no letters, no logos, no watermark.';
const MAX_STOCK_ASSET_BYTES = 20 * 1024 * 1024;
const PALETTES = [
  ['#08121d', '#25415b', '#d09052'],
  ['#100b1b', '#41243b', '#cf7758'],
  ['#071613', '#1d4947', '#c19c60'],
  ['#17100b', '#51331e', '#e2a35e'],
  ['#0b1021', '#26345a', '#8e719e'],
];

export function isZeroImageQuotaError(error) {
  const details = [];
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.message === 'string') details.push(current.message);
    current = current.cause;
  }
  const message = details.join(' ');
  return getGeminiErrorStatus(error) === 429
    && /(?:limit|quota)[\s\S]{0,80}\b0\b/i.test(message);
}

export function createImageQuotaCache() {
  const exhaustedKeys = new Set();
  const fingerprint = (apiKey) => createHash('sha256').update(apiKey).digest('hex');
  return {
    availableKeys(apiKeys) {
      return apiKeys.filter((apiKey) => !exhaustedKeys.has(fingerprint(apiKey)));
    },
    rememberZeroQuota(apiKey, error) {
      if (!isZeroImageQuotaError(error)) return false;
      exhaustedKeys.add(fingerprint(apiKey));
      return true;
    },
  };
}

const imageQuotaCache = createImageQuotaCache();

const SCENE_PLAN_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    scenes: {
      type: Type.ARRAY,
      minItems: '4',
      maxItems: '5',
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          visualBeat: { type: Type.STRING },
          prompt: { type: Type.STRING },
        },
        required: ['start', 'end', 'visualBeat', 'prompt'],
        maxProperties: '4',
      },
    },
  },
  required: ['scenes'],
  maxProperties: '1',
};

function parseJsonResponse(response, label) {
  const text = response.text?.trim();
  if (!text) throw new Error(`Gemini returned an empty ${label} response.`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Gemini returned invalid ${label} JSON.`, { cause: error });
  }
}

function createFallbackPlan(script, durationSeconds, mood) {
  const sentenceChunks = script.match(/[^.!?।]+[.!?।]?/gu)?.map((part) => part.trim()).filter(Boolean) ?? [script];
  const count = 5;
  const words = script.trim().split(/\s+/u);
  return Array.from({ length: count }, (_, index) => {
    const start = (durationSeconds * index) / count;
    const end = (durationSeconds * (index + 1)) / count;
    const excerpt = words.slice(
      Math.floor((words.length * index) / count),
      Math.floor((words.length * (index + 1)) / count),
    ).join(' ');
    const sentence = sentenceChunks[index % sentenceChunks.length];
    return {
      start,
      end,
      visualBeat: `${sentence} ${excerpt}`.trim(),
      prompt: `${sentence}. Cinematic visual metaphor for: ${excerpt}. ${mood}. ${IMAGE_PROMPT_SUFFIX}`,
    };
  });
}

function normalizeScenePlan(candidate, durationSeconds) {
  if (!Array.isArray(candidate) || candidate.length < 4 || candidate.length > 5) return null;
  const scenes = [];
  let previousEnd = 0;
  for (const [index, scene] of candidate.entries()) {
    if (
      !scene ||
      typeof scene.start !== 'number' ||
      typeof scene.end !== 'number' ||
      typeof scene.prompt !== 'string' ||
      typeof scene.visualBeat !== 'string' ||
      scene.prompt.trim().length < 20 ||
      !scene.visualBeat.trim() ||
      Math.abs(scene.start - previousEnd) > 0.15 ||
      (index === candidate.length - 1 && Math.abs(scene.end - durationSeconds) > 0.15) ||
      scene.end <= scene.start
    ) {
      return null;
    }
    const end = index === candidate.length - 1 ? durationSeconds : scene.end;
    if (end > durationSeconds + 0.15) return null;
    scenes.push({
      start: previousEnd,
      end,
      visualBeat: scene.visualBeat.trim(),
      prompt: `${scene.prompt.trim()} ${IMAGE_PROMPT_SUFFIX}`,
    });
    previousEnd = end;
  }
  if (Math.abs(previousEnd - durationSeconds) > 0.15) return null;
  scenes[scenes.length - 1].end = durationSeconds;
  return scenes;
}

export async function planCinematicScenes({ script, durationSeconds, visualMood = 'dark, atmospheric and suspenseful' }) {
  const prompt = [
    'Break this exact voiceover into 4 or 5 cohesive visual story beats for a vertical YouTube Short.',
    `The full video lasts exactly ${durationSeconds.toFixed(2)} seconds. Use exact contiguous timestamps starting at 0 and ending at ${durationSeconds.toFixed(2)}.`,
    'Return only JSON: {"scenes":[{"start":0,"end":4,"visualBeat":"short description","prompt":"ultra-detailed image prompt"}]}.',
    `Visual mood direction: ${visualMood}.`,
    `Voiceover script: ${script}`,
    'Make each beat visually distinct while maintaining the same cinematic world, characters, palette and lighting continuity. Every image prompt must describe a specific photorealistic cinematic shot in dark moody lighting, vertical 9:16 composition, with no text inside the image.',
  ].join('\n\n');

  try {
    const { value: response } = await runGeminiWithFallback({
      models: PLAN_MODELS,
      invoke: ({ apiKey, model }) => {
        const client = new GoogleGenAI({
          apiKey,
          httpOptions: { timeout: 12000, retryOptions: { attempts: 1 } },
        });
        return client.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: SCENE_PLAN_RESPONSE_SCHEMA,
            temperature: 0.5,
          },
        });
      },
    });
    const parsed = parseJsonResponse(response, 'scene plan');
    const scenes = normalizeScenePlan(parsed.scenes, durationSeconds);
    if (scenes) return scenes;
    console.warn('[visuals] Gemini returned an invalid scene plan; using structured local scene beats.');
  } catch (error) {
    console.warn(`[visuals] Gemini scene planning failed; using structured local scene beats: ${error.message}`);
  }
  return createFallbackPlan(script, durationSeconds, visualMood);
}

async function generateImage(prompt) {
  const apiKeys = imageQuotaCache.availableKeys(getGeminiApiKeys());
  if (!apiKeys.length) {
    throw new Error('Gemini image generation is skipped because all configured keys have a cached zero quota.');
  }
  const { value } = await runGeminiWithFallback({
    models: [IMAGE_MODEL],
    apiKeys,
    maxRetries: Math.min(3, apiKeys.length - 1),
    invoke: async ({ apiKey }) => {
      try {
        const client = new GoogleGenAI({
          apiKey,
          httpOptions: { timeout: 20000, retryOptions: { attempts: 1 } },
        });
        const response = await client.models.generateContent({
          model: IMAGE_MODEL,
          contents: prompt,
          config: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: '9:16', imageSize: '1K' },
          },
        });
        const imagePart = response.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data);
        if (!imagePart?.inlineData?.data) throw new Error('Gemini image model returned no image data.');
        return Buffer.from(imagePart.inlineData.data, 'base64');
      } catch (error) {
        imageQuotaCache.rememberZeroQuota(apiKey, error);
        throw error;
      }
    },
  });
  return { bytes: value };
}

function seedFor(index) {
  return (index + 1) * 2654435761 >>> 0;
}

function createGradientFrame(index) {
  const canvas = createCanvas(CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  const context = canvas.getContext('2d');
  const [base, mid, light] = PALETTES[index % PALETTES.length];
  const background = context.createLinearGradient(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  background.addColorStop(0, base);
  background.addColorStop(0.58, mid);
  background.addColorStop(1, '#05070c');
  context.fillStyle = background;
  context.fillRect(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);

  const glow = context.createRadialGradient(
    CINEMATIC_FRAME_WIDTH * 0.68,
    CINEMATIC_FRAME_HEIGHT * 0.32,
    4,
    CINEMATIC_FRAME_WIDTH * 0.68,
    CINEMATIC_FRAME_HEIGHT * 0.32,
    CINEMATIC_FRAME_WIDTH * 0.72,
  );
  glow.addColorStop(0, `${light}55`);
  glow.addColorStop(1, `${light}00`);
  context.fillStyle = glow;
  context.fillRect(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);

  let seed = seedFor(index);
  for (let particle = 0; particle < 1800; particle += 1) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const x = seed % CINEMATIC_FRAME_WIDTH;
    seed = (1664525 * seed + 1013904223) >>> 0;
    const y = seed % CINEMATIC_FRAME_HEIGHT;
    const alpha = (seed % 12) / 100;
    context.fillStyle = `rgba(255,230,190,${alpha})`;
    context.fillRect(x, y, 1, 1);
  }
  return canvas.toBuffer('image/jpeg', 82);
}

async function writeImageKeyframe(outputPath, bytes, index) {
  const image = await loadImage(bytes);
  const canvas = createCanvas(CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  const context = canvas.getContext('2d');
  const scale = Math.max(CINEMATIC_FRAME_WIDTH / image.width, CINEMATIC_FRAME_HEIGHT / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  context.drawImage(
    image,
    (CINEMATIC_FRAME_WIDTH - drawWidth) / 2,
    (CINEMATIC_FRAME_HEIGHT - drawHeight) / 2,
    drawWidth,
    drawHeight,
  );
  drawScenePolish(context, index, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  await writeFile(outputPath, canvas.toBuffer('image/jpeg', 84));
}

function drawScenePolish(context, index, width, height) {
  const vignette = context.createRadialGradient(width / 2, height / 2, height * 0.14, width / 2, height / 2, height * 0.73);
  vignette.addColorStop(0, 'rgba(0,0,0,0)');
  vignette.addColorStop(0.72, 'rgba(0,0,0,0.12)');
  vignette.addColorStop(1, 'rgba(0,0,0,0.68)');
  context.fillStyle = vignette;
  context.fillRect(0, 0, width, height);

  const topBottom = context.createLinearGradient(0, 0, 0, height);
  topBottom.addColorStop(0, 'rgba(0,0,0,0.46)');
  topBottom.addColorStop(0.22, 'rgba(0,0,0,0)');
  topBottom.addColorStop(0.72, 'rgba(0,0,0,0)');
  topBottom.addColorStop(1, 'rgba(0,0,0,0.6)');
  context.fillStyle = topBottom;
  context.fillRect(0, 0, width, height);

  let seed = seedFor(index + 11);
  for (let particle = 0; particle < 34; particle += 1) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const x = seed % width;
    seed = (1664525 * seed + 1013904223) >>> 0;
    const y = seed % height;
    const radius = 0.6 + (seed % 18) / 10;
    context.globalAlpha = 0.12 + (seed % 12) / 100;
    context.shadowColor = '#f4c98a';
    context.shadowBlur = 7;
    context.fillStyle = '#f4c98a';
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
  context.shadowBlur = 0;
}

function createScenePolish(index) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  drawScenePolish(canvas.getContext('2d'), index, WIDTH, HEIGHT);
  return canvas.toBuffer('image/png');
}

function splitCaptionBeats(subtitleBeats) {
  const cues = [];
  for (const beat of subtitleBeats) {
    const words = beat.text.trim().split(/\s+/u).filter(Boolean);
    const groupCount = Math.ceil(words.length / 3);
    const duration = beat.end - beat.start;
    for (let index = 0; index < groupCount; index += 1) {
      cues.push({
        text: words.slice(index * 3, (index + 1) * 3).join(' '),
        start: beat.start + (duration * index) / groupCount,
        end: beat.start + (duration * (index + 1)) / groupCount,
      });
    }
  }
  return cues;
}

function formatAssTime(seconds) {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const wholeSeconds = Math.floor((centiseconds % 6000) / 100);
  const fraction = centiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(fraction).padStart(2, '0')}`;
}

function escapeAssText(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

export function createAssSubtitleContent(cues, sceneStart = 0, sceneEnd = Number.POSITIVE_INFINITY) {
  const dialogue = cues.flatMap((cue) => {
    const start = Math.max(cue.start, sceneStart) - sceneStart;
    const end = Math.min(cue.end, sceneEnd) - sceneStart;
    if (end <= start) return [];
    return [`Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},Caption,,0,0,0,,${escapeAssText(cue.text)}`];
  });
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${WIDTH}`,
    `PlayResY: ${HEIGHT}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Caption,Arial,58,&H00FFFFFF,&H000000FF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,3,2,2,40,40,250,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...dialogue,
    '',
  ].join('\n');
}

function createStockQuery(visualBeat) {
  return visualBeat.replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 100);
}

function formatStockError(error) {
  let message = error instanceof Error ? error.message : 'Unknown stock-provider error.';
  for (const apiKey of [process.env.PEXELS_API_KEY, process.env.PIXABAY_API_KEY]) {
    if (apiKey?.trim()) message = message.replaceAll(apiKey.trim(), '[redacted]');
  }
  return message.replace(/(https?:\/\/[^\s?]+)\?[^\s]*/g, '$1?[redacted]');
}

async function downloadStockAsset(url, targetPath, allowedDomain) {
  const parsedUrl = new URL(url);
  if (
    parsedUrl.protocol !== 'https:' ||
    (parsedUrl.hostname !== allowedDomain && !parsedUrl.hostname.endsWith(`.${allowedDomain}`))
  ) {
    throw new Error('Stock provider returned an unsupported asset URL.');
  }
  const response = await fetch(parsedUrl, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Stock asset download returned HTTP ${response.status}.`);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_STOCK_ASSET_BYTES) {
    console.warn('[visuals] Skipping a stock asset larger than the per-scene 20 MB limit.');
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Stock provider returned an empty asset response.');
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_STOCK_ASSET_BYTES) {
      await reader.cancel();
      console.warn('[visuals] Skipping a stock asset larger than the per-scene 20 MB limit.');
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  if (!totalBytes) throw new Error('Stock provider returned an empty asset response.');
  await writeFile(targetPath, Buffer.concat(chunks, totalBytes));
  return targetPath;
}

async function fetchPexelsVideo(query, workDirectory, index) {
  const apiKey = process.env.PEXELS_API_KEY?.trim();
  if (!apiKey || !query) return null;
  try {
    const searchResponse = await fetch(
      `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=portrait&per_page=1`,
      { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(8000) },
    );
    if (!searchResponse.ok) throw new Error(`Pexels returned HTTP ${searchResponse.status}.`);
    const search = await searchResponse.json();
    const videoFile = search.videos?.[0]?.video_files
      ?.filter((file) => file.file_type === 'video/mp4' && file.width && file.height > file.width && file.width <= 1080)
      .sort((left, right) => right.width - left.width)[0];
    if (!videoFile?.link) return null;
    const targetPath = path.join(workDirectory, `stock-video-${index}-${randomUUID()}.mp4`);
    return await downloadStockAsset(videoFile.link, targetPath, 'pexels.com');
  } catch (error) {
    console.warn(`[visuals] Pexels video fallback failed: ${formatStockError(error)}`);
    return null;
  }
}

async function fetchPixabayVideo(query, workDirectory, index) {
  const apiKey = process.env.PIXABAY_API_KEY?.trim();
  if (!apiKey || !query) return null;
  try {
    const searchUrl = new URL('https://pixabay.com/api/videos/');
    searchUrl.searchParams.set('key', apiKey);
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('orientation', 'vertical');
    searchUrl.searchParams.set('per_page', '1');
    const searchResponse = await fetch(searchUrl, { signal: AbortSignal.timeout(8000) });
    if (!searchResponse.ok) throw new Error(`Pixabay returned HTTP ${searchResponse.status}.`);
    const search = await searchResponse.json();
    const videoFile = Object.values(search.hits?.[0]?.videos ?? {})
      .filter((file) => file.url && file.width && file.height > file.width && file.width <= 1080)
      .sort((left, right) => right.width - left.width)[0];
    if (!videoFile?.url) return null;
    const targetPath = path.join(workDirectory, `stock-video-${index}-${randomUUID()}.mp4`);
    return await downloadStockAsset(videoFile.url, targetPath, 'pixabay.com');
  } catch (error) {
    console.warn(`[visuals] Pixabay video fallback failed: ${formatStockError(error)}`);
    return null;
  }
}

async function fetchPexelsPhoto(query, workDirectory, index) {
  const apiKey = process.env.PEXELS_API_KEY?.trim();
  if (!apiKey || !query) return null;
  try {
    const searchUrl = new URL('https://api.pexels.com/v1/search');
    searchUrl.searchParams.set('query', query);
    searchUrl.searchParams.set('orientation', 'portrait');
    searchUrl.searchParams.set('per_page', '1');
    const searchResponse = await fetch(searchUrl, {
      headers: { Authorization: apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!searchResponse.ok) throw new Error(`Pexels returned HTTP ${searchResponse.status}.`);
    const search = await searchResponse.json();
    const photo = search.photos?.find((item) => item.height > item.width && item.src?.portrait);
    if (!photo?.src?.portrait) return null;
    const targetPath = path.join(workDirectory, `stock-photo-${index}-${randomUUID()}.jpg`);
    return await downloadStockAsset(photo.src.portrait, targetPath, 'pexels.com');
  } catch (error) {
    console.warn(`[visuals] Pexels photo fallback failed: ${formatStockError(error)}`);
    return null;
  }
}

async function fetchPixabayPhoto(query, workDirectory, index) {
  const apiKey = process.env.PIXABAY_API_KEY?.trim();
  if (!apiKey || !query) return null;
  try {
    const searchUrl = new URL('https://pixabay.com/api/');
    searchUrl.searchParams.set('key', apiKey);
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('image_type', 'photo');
    searchUrl.searchParams.set('orientation', 'vertical');
    searchUrl.searchParams.set('per_page', '1');
    searchUrl.searchParams.set('safesearch', 'true');
    const searchResponse = await fetch(searchUrl, { signal: AbortSignal.timeout(8000) });
    if (!searchResponse.ok) throw new Error(`Pixabay returned HTTP ${searchResponse.status}.`);
    const search = await searchResponse.json();
    const photo = search.hits?.find((item) => item.imageHeight > item.imageWidth && item.largeImageURL);
    if (!photo?.largeImageURL) return null;
    const targetPath = path.join(workDirectory, `stock-photo-${index}-${randomUUID()}.jpg`);
    return await downloadStockAsset(photo.largeImageURL, targetPath, 'pixabay.com');
  } catch (error) {
    console.warn(`[visuals] Pixabay photo fallback failed: ${formatStockError(error)}`);
    return null;
  }
}

async function fetchStockVisual(visualBeat, workDirectory, index) {
  const query = createStockQuery(visualBeat);
  const providers = [
    () => fetchPexelsVideo(query, workDirectory, index),
    () => fetchPixabayVideo(query, workDirectory, index),
    () => fetchPexelsPhoto(query, workDirectory, index),
    () => fetchPixabayPhoto(query, workDirectory, index),
  ];
  for (const fetchVisual of providers) {
    const mediaPath = await fetchVisual();
    if (!mediaPath) continue;
    const mediaType = path.extname(mediaPath).toLowerCase() === '.mp4' ? 'video' : 'image';
    return { mediaPath, mediaType };
  }
  return null;
}

export async function createCinematicVisuals({ script, durationSeconds, subtitleBeats, visualMood, workDirectory }) {
  await mkdir(workDirectory, { recursive: true });
  const scenes = await planCinematicScenes({ script, durationSeconds, visualMood });
  let imageGenerationUnavailable = false;
  const mediaScenes = [];

  for (const [index, scene] of scenes.entries()) {
    const mediaPath = path.join(workDirectory, `scene-${index}-${randomUUID()}.jpg`);
    if (!imageGenerationUnavailable) {
      try {
        const image = await generateImage(scene.prompt);
        if (image.bytes.length > 15 * 1024 * 1024) {
          throw new Error('AI image generation returned an image larger than the 15 MB per-scene limit.');
        }
        await writeImageKeyframe(mediaPath, image.bytes, index);
        mediaScenes.push({ ...scene, mediaPath, mediaType: 'image', cameraMotion: true });
        global.gc?.();
        continue;
      } catch (error) {
        imageGenerationUnavailable = true;
        console.warn(`[visuals] AI image generation unavailable; switching to stock visuals: ${error.message}`);
      }
    }

    const stockVisual = await fetchStockVisual(scene.visualBeat, workDirectory, index);
    if (stockVisual?.mediaType === 'video') {
      mediaScenes.push({ ...scene, ...stockVisual });
      global.gc?.();
      continue;
    }
    if (stockVisual?.mediaType === 'image') {
      const stockFramePath = path.join(workDirectory, `stock-frame-${index}-${randomUUID()}.jpg`);
      await writeImageKeyframe(stockFramePath, await readFile(stockVisual.mediaPath), index);
      mediaScenes.push({ ...scene, mediaPath: stockFramePath, mediaType: 'image', cameraMotion: true });
      global.gc?.();
      continue;
    }

    const fallbackPath = path.join(workDirectory, `gradient-${index}-${randomUUID()}.jpg`);
    await writeImageKeyframe(fallbackPath, createGradientFrame(index), index);
    mediaScenes.push({ ...scene, mediaPath: fallbackPath, mediaType: 'image' });
    global.gc?.();
  }

  const polishedScenes = [];
  for (const [index, scene] of mediaScenes.entries()) {
    if (scene.mediaType === 'image') {
      polishedScenes.push(scene);
      continue;
    }
    const polishPath = path.join(workDirectory, `polish-${index}-${randomUUID()}.png`);
    await writeFile(polishPath, createScenePolish(index));
    polishedScenes.push({ ...scene, polishPath });
  }

  const captionCues = splitCaptionBeats(subtitleBeats);

  return {
    scenes: polishedScenes,
    captions: { cues: captionCues },
  };
}

export { createFallbackPlan, normalizeScenePlan, splitCaptionBeats };
