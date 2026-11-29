import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { GoogleGenAI } from '@google/genai';
import { runGeminiWithFallback } from './geminiApiKeys.js';

const WIDTH = 720;
const HEIGHT = 1280;
export const CINEMATIC_FRAME_WIDTH = 792;
export const CINEMATIC_FRAME_HEIGHT = 1408;
const PLAN_MODELS = ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];
const IMAGE_MODEL = 'gemini-2.5-flash-image';
const IMAGE_PROMPT_SUFFIX = 'Vertical 9:16 composition, photorealistic cinematic art direction, dark moody lighting, rich atmospheric depth, natural film grain, tactile realistic detail, subject framed safely for a mobile screen, no text, no letters, no logos, no watermark.';
const PALETTES = [
  ['#08121d', '#25415b', '#d09052'],
  ['#100b1b', '#41243b', '#cf7758'],
  ['#071613', '#1d4947', '#c19c60'],
  ['#17100b', '#51331e', '#e2a35e'],
  ['#0b1021', '#26345a', '#8e719e'],
];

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
          config: { responseMimeType: 'application/json', temperature: 0.5 },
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
  const { value } = await runGeminiWithFallback({
    models: [IMAGE_MODEL],
    maxRetries: 3,
    invoke: async ({ apiKey }) => {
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

function drawCaption(context, text, centerY) {
  context.font = '900 64px Arial';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = 9;
  context.strokeStyle = '#050505';
  context.fillStyle = '#ffffff';
  context.shadowColor = 'rgba(0,0,0,0.82)';
  context.shadowBlur = 10;
  context.shadowOffsetX = 0;
  context.shadowOffsetY = 5;
  const words = text.toLocaleUpperCase().split(/\s+/u);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && context.measureText(next).width > WIDTH - 80) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  const lineHeight = 76;
  lines.forEach((captionLine, index) => {
    const y = centerY + (index - (lines.length - 1) / 2) * lineHeight;
    context.strokeText(captionLine, WIDTH / 2, y, WIDTH - 70);
    context.fillText(captionLine, WIDTH / 2, y, WIDTH - 70);
  });
}

function drawCaptionAtlas(cues) {
  const rowHeight = 200;
  const canvas = createCanvas(WIDTH, rowHeight * (cues.length + 1));
  const context = canvas.getContext('2d');
  cues.forEach((cue, index) => {
    drawCaption(context, cue.text, index * rowHeight + rowHeight / 2);
  });
  return { bytes: canvas.toBuffer('image/png'), rowHeight };
}

async function fetchPexelsVideo(visualBeat, targetPath) {
  const apiKey = process.env.PEXELS_API_KEY?.trim();
  if (!apiKey) return null;
  const query = visualBeat.replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 100);
  if (!query) return null;

  try {
    const searchResponse = await fetch(
      `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=portrait&per_page=1`,
      { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(12000) },
    );
    if (!searchResponse.ok) throw new Error(`Pexels search returned HTTP ${searchResponse.status}.`);
    const search = await searchResponse.json();
    const video = search.videos?.[0];
    const videoFile = video?.video_files
      ?.filter((file) => file.file_type === 'video/mp4' && file.width && file.height > file.width && file.width <= 1080)
      .sort((left, right) => right.width - left.width)[0];
    if (!videoFile?.link) return null;

    const videoResponse = await fetch(videoFile.link, { signal: AbortSignal.timeout(20000) });
    if (!videoResponse.ok) throw new Error(`Pexels video download returned HTTP ${videoResponse.status}.`);
    const contentLength = Number(videoResponse.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > 20 * 1024 * 1024) {
      console.warn('[visuals] Skipping a Pexels clip larger than the per-scene 20 MB limit.');
      return null;
    }
    const reader = videoResponse.body?.getReader();
    if (!reader) throw new Error('Pexels returned an empty video response.');
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > 20 * 1024 * 1024) {
        await reader.cancel();
        console.warn('[visuals] Skipping a Pexels clip larger than the per-scene 20 MB limit.');
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    await writeFile(targetPath, Buffer.concat(chunks, totalBytes));
    return targetPath;
  } catch (error) {
    console.warn(`[visuals] Pexels fallback failed: ${error.message}`);
    return null;
  }
}

export async function createCinematicVisuals({ script, durationSeconds, subtitleBeats, visualMood, workDirectory }) {
  await mkdir(workDirectory, { recursive: true });
  const scenes = await planCinematicScenes({ script, durationSeconds, visualMood });
  let imageGenerationUnavailable = false;
  const mediaScenes = [];

  for (const [index, scene] of scenes.entries()) {
    const mediaPath = path.join(workDirectory, `scene-${index}-${randomUUID()}.jpg`);
    let mediaType = 'image';
    if (!imageGenerationUnavailable) {
      try {
        const image = await generateImage(scene.prompt);
        if (image.bytes.length > 15 * 1024 * 1024) {
          throw new Error('AI image generation returned an image larger than the 15 MB per-scene limit.');
        }
        await writeImageKeyframe(mediaPath, image.bytes, index);
        mediaScenes.push({ ...scene, mediaPath, mediaType, cameraMotion: true });
        global.gc?.();
        continue;
      } catch (error) {
        imageGenerationUnavailable = true;
        console.warn(`[visuals] AI image generation unavailable; switching to visual fallbacks: ${error.message}`);
      }
    }

    const pexelsPath = path.join(workDirectory, `pexels-${index}-${randomUUID()}.mp4`);
    const videoPath = await fetchPexelsVideo(scene.visualBeat, pexelsPath);
    if (videoPath) {
      mediaScenes.push({ ...scene, mediaPath: videoPath, mediaType: 'video' });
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
  const captionPath = path.join(workDirectory, `captions-${randomUUID()}.png`);
  const captionAtlas = drawCaptionAtlas(captionCues);
  await writeFile(captionPath, captionAtlas.bytes);

  return {
    scenes: polishedScenes,
    captions: { cues: captionCues, path: captionPath, rowHeight: captionAtlas.rowHeight },
  };
}

export { createFallbackPlan, normalizeScenePlan, splitCaptionBeats };
