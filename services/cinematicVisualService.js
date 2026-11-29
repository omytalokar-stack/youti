import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { GoogleGenAI, Type } from '@google/genai';
import {
  getGeminiApiKeys,
  removeUndefinedConfigValues,
  runGeminiWithFallback,
} from './geminiApiKeys.js';

const WIDTH = 720;
const HEIGHT = 1280;
export const CINEMATIC_FRAME_WIDTH = 792;
export const CINEMATIC_FRAME_HEIGHT = 1408;
export const CINEMATIC_FRAME_RATE = 8;
const PLAN_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const SCENE_TYPES = [
  'hero_silhouette',
  'split_comparison',
  'mind_spotlight',
  'timeline_reveal',
];
const SCENE_TYPE_SET = new Set(SCENE_TYPES);
const PALETTES = [
  { base: '#08121d', mid: '#25415b', accent: '#e5ae69', cool: '#65c9c4' },
  { base: '#100b1b', mid: '#41243b', accent: '#e59467', cool: '#9b86dc' },
  { base: '#071613', mid: '#1d4947', accent: '#dfbd73', cool: '#67c9a1' },
  { base: '#17100b', mid: '#51331e', accent: '#f0b968', cool: '#d88766' },
  { base: '#0b1021', mid: '#26345a', accent: '#d5a4ee', cool: '#79c5ee' },
];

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
          sceneType: { type: Type.STRING, enum: SCENE_TYPES },
          subject: { type: Type.STRING },
          prop: { type: Type.STRING },
          leftLabel: { type: Type.STRING },
          rightLabel: { type: Type.STRING },
          steps: {
            type: Type.ARRAY,
            minItems: '3',
            maxItems: '4',
            items: { type: Type.STRING },
          },
          prompt: { type: Type.STRING },
        },
        required: [
          'start',
          'end',
          'visualBeat',
          'sceneType',
          'subject',
          'prop',
          'leftLabel',
          'rightLabel',
          'steps',
          'prompt',
        ],
        maxProperties: '10',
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

function wordsFrom(value, limit = 4) {
  return String(value ?? '')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, limit);
}

function createFallbackPlan(script, durationSeconds, mood) {
  const sentenceChunks = script.match(/[^.!?।]+[.!?।]?/gu)?.map((part) => part.trim()).filter(Boolean) ?? [script];
  const sceneTypes = [
    'hero_silhouette',
    'split_comparison',
    'mind_spotlight',
    'timeline_reveal',
    'hero_silhouette',
  ];
  const props = ['temple arch', 'two contrasting paths', 'neural core', 'illuminated pillars', 'glowing horizon'];
  const words = script.trim().split(/\s+/u);
  return Array.from({ length: 5 }, (_, index) => {
    const start = (durationSeconds * index) / 5;
    const end = (durationSeconds * (index + 1)) / 5;
    const excerpt = words.slice(
      Math.floor((words.length * index) / 5),
      Math.floor((words.length * (index + 1)) / 5),
    ).join(' ');
    const sentence = sentenceChunks[index % sentenceChunks.length];
    return {
      start,
      end,
      visualBeat: `${sentence} ${excerpt}`.trim(),
      sceneType: sceneTypes[index],
      subject: excerpt.slice(0, 72) || 'A curious thinker',
      prop: props[index],
      leftLabel: 'USUAL',
      rightLabel: 'SMART',
      steps: wordsFrom(excerpt, 4).length >= 3
        ? wordsFrom(excerpt, 4)
        : ['NOTICE', 'CONNECT', 'REVEAL'],
      prompt: `${sentence}. ${mood}. Layered cinematic 2D vector storyboard with purposeful motion.`,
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
      !SCENE_TYPE_SET.has(scene.sceneType) ||
      scene.prompt.trim().length < 20 ||
      !scene.visualBeat.trim() ||
      Math.abs(scene.start - previousEnd) > 0.15 ||
      (index === candidate.length - 1 && Math.abs(scene.end - durationSeconds) > 0.15) ||
      scene.end <= scene.start ||
      scene.end > durationSeconds + 0.15
    ) {
      return null;
    }
    const steps = Array.isArray(scene.steps)
      ? scene.steps.filter((step) => typeof step === 'string' && step.trim()).slice(0, 4)
      : [];
    scenes.push({
      start: previousEnd,
      end: index === candidate.length - 1 ? durationSeconds : scene.end,
      visualBeat: scene.visualBeat.trim(),
      sceneType: scene.sceneType,
      subject: typeof scene.subject === 'string' && scene.subject.trim()
        ? scene.subject.trim()
        : scene.visualBeat.trim(),
      prop: typeof scene.prop === 'string' ? scene.prop.trim() : '',
      leftLabel: typeof scene.leftLabel === 'string' ? scene.leftLabel.trim() : '',
      rightLabel: typeof scene.rightLabel === 'string' ? scene.rightLabel.trim() : '',
      steps,
      prompt: scene.prompt.trim(),
    });
    previousEnd = scene.end;
  }
  if (Math.abs(previousEnd - durationSeconds) > 0.15) return null;
  scenes[scenes.length - 1].end = durationSeconds;
  return scenes;
}

export async function planCinematicScenes({
  script,
  durationSeconds,
  visualMood = 'dark, atmospheric and suspenseful',
}) {
  const prompt = [
    'Break this exact voiceover into 4 or 5 cohesive vertical 2D vector storyboard beats.',
    `The full video lasts exactly ${durationSeconds.toFixed(2)} seconds. Use contiguous timestamps starting at 0 and ending at ${durationSeconds.toFixed(2)}.`,
    'Return only JSON with this shape: {"scenes":[{"start":0,"end":4,"visualBeat":"...","sceneType":"hero_silhouette","subject":"...","prop":"...","leftLabel":"...","rightLabel":"...","steps":["...","...","..."],"prompt":"..."}]}.',
    `Visual mood direction: ${visualMood}.`,
    `Voiceover script: ${script}`,
    'Choose sceneType only from hero_silhouette, split_comparison, mind_spotlight, timeline_reveal. Use a scene type that clarifies that beat, rotate types when natural, and keep the same palette and visual world. Supply concise subject and prop descriptions, contrasting short labels for split_comparison, and 3-4 short progressive labels for steps. Describe clear layered shapes and purposeful motion in prompt; do not request photoreal images or text embedded in a generated image.',
  ].join('\n\n');

  try {
    const { value: response } = await runGeminiWithFallback({
      models: PLAN_MODELS,
      invoke: ({ apiKey, model }) => {
        const client = new GoogleGenAI({
          apiKey,
          httpOptions: { timeout: 12000, retryOptions: { attempts: 1 } },
        });
        return client.models.generateContent(removeUndefinedConfigValues({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: SCENE_PLAN_RESPONSE_SCHEMA,
            temperature: 0.5,
          },
        }));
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

function safeLabel(value, fallback, maxLength = 28) {
  const cleaned = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  return (cleaned || fallback).slice(0, maxLength);
}

function drawBackground(context, palette, timeSeconds) {
  const background = context.createLinearGradient(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  background.addColorStop(0, palette.base);
  background.addColorStop(0.55, palette.mid);
  background.addColorStop(1, '#05070c');
  context.fillStyle = background;
  context.fillRect(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);

  const pulse = 0.96 + Math.sin(timeSeconds * 1.15) * 0.04;
  const glow = context.createRadialGradient(
    CINEMATIC_FRAME_WIDTH * 0.5,
    CINEMATIC_FRAME_HEIGHT * 0.4,
    8,
    CINEMATIC_FRAME_WIDTH * 0.5,
    CINEMATIC_FRAME_HEIGHT * 0.4,
    CINEMATIC_FRAME_HEIGHT * pulse,
  );
  glow.addColorStop(0, `${palette.accent}38`);
  glow.addColorStop(0.55, `${palette.cool}16`);
  glow.addColorStop(1, '#05070c00');
  context.fillStyle = glow;
  context.fillRect(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);

  const floorY = CINEMATIC_FRAME_HEIGHT * 0.76;
  const floor = context.createLinearGradient(0, floorY, 0, CINEMATIC_FRAME_HEIGHT);
  floor.addColorStop(0, '#10192500');
  floor.addColorStop(1, '#020409cc');
  context.fillStyle = floor;
  context.fillRect(0, floorY, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT - floorY);
}

function drawVignette(context) {
  const vignette = context.createRadialGradient(
    CINEMATIC_FRAME_WIDTH / 2,
    CINEMATIC_FRAME_HEIGHT / 2,
    CINEMATIC_FRAME_HEIGHT * 0.16,
    CINEMATIC_FRAME_WIDTH / 2,
    CINEMATIC_FRAME_HEIGHT / 2,
    CINEMATIC_FRAME_HEIGHT * 0.78,
  );
  vignette.addColorStop(0, 'rgba(0,0,0,0)');
  vignette.addColorStop(0.72, 'rgba(0,0,0,0.12)');
  vignette.addColorStop(1, 'rgba(0,0,0,0.7)');
  context.fillStyle = vignette;
  context.fillRect(0, 0, CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
}

function drawDust(context, sceneIndex, timeSeconds, palette) {
  for (let particle = 0; particle < 22; particle += 1) {
    const baseX = (particle * 173 + sceneIndex * 67) % CINEMATIC_FRAME_WIDTH;
    const baseY = (particle * 317 + sceneIndex * 109) % CINEMATIC_FRAME_HEIGHT;
    const x = baseX + Math.sin(timeSeconds * 0.4 + particle) * 14;
    const y = (baseY - timeSeconds * (10 + particle % 5) + CINEMATIC_FRAME_HEIGHT * 4)
      % CINEMATIC_FRAME_HEIGHT;
    const radius = particle % 5 === 0 ? 2.2 : 1.2;
    context.globalAlpha = 0.18 + ((particle * 7) % 8) / 40;
    context.fillStyle = particle % 4 === 0 ? palette.cool : palette.accent;
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
}

function drawArchStage(context, palette) {
  const width = CINEMATIC_FRAME_WIDTH;
  const height = CINEMATIC_FRAME_HEIGHT;
  context.save();
  context.strokeStyle = `${palette.accent}44`;
  context.lineWidth = 16;
  context.beginPath();
  context.moveTo(width * 0.14, height * 0.75);
  context.lineTo(width * 0.14, height * 0.41);
  context.quadraticCurveTo(width * 0.5, height * 0.12, width * 0.86, height * 0.41);
  context.lineTo(width * 0.86, height * 0.75);
  context.stroke();

  const pillar = context.createLinearGradient(0, height * 0.38, 0, height * 0.76);
  pillar.addColorStop(0, `${palette.accent}55`);
  pillar.addColorStop(1, '#080d16');
  context.fillStyle = pillar;
  context.fillRect(width * 0.1, height * 0.4, width * 0.055, height * 0.37);
  context.fillRect(width * 0.845, height * 0.4, width * 0.055, height * 0.37);
  context.fillStyle = `${palette.accent}35`;
  context.fillRect(width * 0.07, height * 0.4, width * 0.12, 14);
  context.fillRect(width * 0.81, height * 0.4, width * 0.12, 14);

  const floorY = height * 0.76;
  context.strokeStyle = `${palette.cool}20`;
  context.lineWidth = 2;
  for (let line = 0; line < 6; line += 1) {
    const y = floorY + line * 38;
    context.beginPath();
    context.moveTo(width * 0.12, y);
    context.lineTo(width * 0.88, y);
    context.stroke();
  }
  context.restore();
}

function drawAura(context, x, y, timeSeconds, palette) {
  const pulse = Math.sin(timeSeconds * 1.9);
  context.save();
  context.shadowColor = palette.accent;
  context.shadowBlur = 26;
  context.strokeStyle = `${palette.accent}55`;
  context.lineWidth = 5;
  for (let ring = 0; ring < 3; ring += 1) {
    const radius = 145 + ring * 38 + pulse * (8 + ring * 2);
    context.beginPath();
    context.ellipse(x, y, radius, radius * 1.28, 0, 0, Math.PI * 2);
    context.stroke();
  }
  context.restore();
}

function drawHeroSilhouette(context, scene, timeSeconds, palette) {
  const width = CINEMATIC_FRAME_WIDTH;
  const height = CINEMATIC_FRAME_HEIGHT;
  drawArchStage(context, palette);
  const centerX = width / 2;
  const breath = Math.sin(timeSeconds * 1.7) * 8;
  const headY = height * 0.43 - breath;
  drawAura(context, centerX, height * 0.5, timeSeconds, palette);

  context.save();
  context.fillStyle = '#05070a';
  context.shadowColor = palette.accent;
  context.shadowBlur = 24;
  context.beginPath();
  context.arc(centerX, headY, 52, 0, Math.PI * 2);
  context.fill();
  context.fillRect(centerX - 27, headY + 38, 54, 72);
  context.beginPath();
  context.moveTo(centerX - 28, headY + 82);
  context.quadraticCurveTo(centerX - 135, headY + 88, centerX - 155, headY + 190);
  context.lineTo(centerX - 112, height * 0.83);
  context.lineTo(centerX + 112, height * 0.83);
  context.lineTo(centerX + 155, headY + 190);
  context.quadraticCurveTo(centerX + 132, headY + 88, centerX + 28, headY + 82);
  context.closePath();
  context.fill();

  const armLift = (0.5 + Math.sin(timeSeconds * 0.85 - 0.8) * 0.5) * 105;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = 44;
  context.strokeStyle = '#05070a';
  context.beginPath();
  context.moveTo(centerX - 104, headY + 116);
  context.lineTo(centerX - 184, headY + 210);
  context.lineTo(centerX - 218, headY + 147 - armLift * 0.35);
  context.moveTo(centerX + 104, headY + 116);
  context.lineTo(centerX + 186, headY + 204);
  context.lineTo(centerX + 222, headY + 117 - armLift);
  context.stroke();
  context.restore();

  context.fillStyle = `${palette.accent}dd`;
  context.font = '700 24px Arial';
  context.textAlign = 'center';
  context.fillText(safeLabel(scene.subject, 'THE THINKER', 30).toLocaleUpperCase(), centerX, height * 0.88);
}

function drawPersonIcon(context, x, y, scale, color, timeSeconds) {
  const bounce = Math.sin(timeSeconds * 2 + x) * 5;
  context.save();
  context.translate(x, y + bounce);
  context.scale(scale, scale);
  context.fillStyle = color;
  context.beginPath();
  context.arc(0, -72, 35, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.moveTo(-52, -24);
  context.quadraticCurveTo(0, -52, 52, -24);
  context.lineTo(76, 108);
  context.lineTo(-76, 108);
  context.closePath();
  context.fill();
  context.restore();
}

function drawSplitComparison(context, scene, timeSeconds, palette) {
  const width = CINEMATIC_FRAME_WIDTH;
  const height = CINEMATIC_FRAME_HEIGHT;
  const midpoint = width / 2;
  context.save();
  context.fillStyle = '#492c33aa';
  context.fillRect(0, height * 0.22, midpoint, height * 0.61);
  context.fillStyle = '#1d4c50aa';
  context.fillRect(midpoint, height * 0.22, midpoint, height * 0.61);
  context.fillStyle = `${palette.accent}17`;
  context.fillRect(0, height * 0.22, midpoint, height * 0.61);
  context.fillStyle = `${palette.cool}17`;
  context.fillRect(midpoint, height * 0.22, midpoint, height * 0.61);

  const dividerX = midpoint + Math.sin(timeSeconds * 2.2) * 9;
  context.shadowColor = palette.accent;
  context.shadowBlur = 24;
  context.strokeStyle = `${palette.accent}ee`;
  context.lineWidth = 6;
  context.beginPath();
  context.moveTo(dividerX, height * 0.2);
  context.lineTo(dividerX + Math.sin(timeSeconds * 3) * 7, height * 0.84);
  context.stroke();
  context.shadowBlur = 0;

  drawPersonIcon(context, width * 0.25, height * 0.57, 0.85, '#11141a', timeSeconds);
  drawPersonIcon(context, width * 0.75, height * 0.57, 0.85, '#070c12', timeSeconds + 0.7);
  context.fillStyle = '#fff2d6';
  context.textAlign = 'center';
  context.font = '700 35px Arial';
  context.fillText(safeLabel(scene.leftLabel, 'USUAL', 16).toLocaleUpperCase(), width * 0.25, height * 0.31);
  context.fillStyle = '#fff4bd';
  context.fillText(safeLabel(scene.rightLabel, 'SMART', 16).toLocaleUpperCase(), width * 0.75, height * 0.31);
  context.font = '700 28px Arial';
  context.fillStyle = palette.accent;
  context.fillText('VS', midpoint, height * 0.49);
  context.restore();
}

function drawBrain(context, centerX, centerY, timeSeconds, palette) {
  const scale = 1 + Math.sin(timeSeconds * 2) * 0.025;
  context.save();
  context.translate(centerX, centerY);
  context.scale(scale, scale);
  context.shadowColor = palette.accent;
  context.shadowBlur = 28;
  context.fillStyle = '#12202c';
  context.strokeStyle = palette.accent;
  context.lineWidth = 8;
  context.beginPath();
  context.moveTo(0, -125);
  context.bezierCurveTo(-88, -170, -145, -90, -110, -25);
  context.bezierCurveTo(-163, 28, -105, 117, -42, 105);
  context.bezierCurveTo(-15, 150, 0, 120, 0, 96);
  context.bezierCurveTo(0, 120, 15, 150, 42, 105);
  context.bezierCurveTo(105, 117, 163, 28, 110, -25);
  context.bezierCurveTo(145, -90, 88, -170, 0, -125);
  context.closePath();
  context.fill();
  context.stroke();
  context.shadowBlur = 0;
  context.strokeStyle = `${palette.cool}dd`;
  context.lineWidth = 5;
  context.beginPath();
  context.moveTo(0, -112);
  context.bezierCurveTo(-30, -60, 28, -20, 0, 18);
  context.bezierCurveTo(-25, 45, 28, 66, 0, 105);
  context.stroke();
  context.restore();
}

function drawClock(context, centerX, centerY, timeSeconds, palette) {
  const radius = 118 + Math.sin(timeSeconds * 1.8) * 5;
  context.save();
  context.shadowColor = palette.accent;
  context.shadowBlur = 26;
  context.fillStyle = '#131b24';
  context.strokeStyle = palette.accent;
  context.lineWidth = 12;
  context.beginPath();
  context.arc(centerX, centerY, radius, 0, Math.PI * 2);
  context.fill();
  context.stroke();
  context.shadowBlur = 0;
  context.strokeStyle = '#fff1c8';
  context.lineWidth = 7;
  for (let tick = 0; tick < 12; tick += 1) {
    const angle = (tick / 12) * Math.PI * 2;
    context.beginPath();
    context.moveTo(centerX + Math.cos(angle) * (radius - 19), centerY + Math.sin(angle) * (radius - 19));
    context.lineTo(centerX + Math.cos(angle) * (radius - 7), centerY + Math.sin(angle) * (radius - 7));
    context.stroke();
  }
  const handAngle = timeSeconds * 0.8;
  context.lineWidth = 8;
  context.beginPath();
  context.moveTo(centerX, centerY);
  context.lineTo(centerX + Math.cos(handAngle) * 68, centerY + Math.sin(handAngle) * 68);
  context.moveTo(centerX, centerY);
  context.lineTo(centerX + Math.cos(handAngle * 0.22 - 1) * 44, centerY + Math.sin(handAngle * 0.22 - 1) * 44);
  context.stroke();
  context.restore();
}

function drawBalance(context, centerX, centerY, timeSeconds, palette) {
  const sway = Math.sin(timeSeconds * 1.2) * 0.08;
  context.save();
  context.translate(centerX, centerY);
  context.rotate(sway);
  context.strokeStyle = palette.accent;
  context.fillStyle = '#111923';
  context.lineWidth = 10;
  context.shadowColor = palette.accent;
  context.shadowBlur = 20;
  context.beginPath();
  context.moveTo(0, -135);
  context.lineTo(0, 110);
  context.moveTo(-120, -85);
  context.lineTo(120, -85);
  context.stroke();
  context.beginPath();
  context.moveTo(-74, -85);
  context.lineTo(-108, 6);
  context.lineTo(-40, 6);
  context.closePath();
  context.moveTo(74, -85);
  context.lineTo(40, 6);
  context.lineTo(108, 6);
  context.closePath();
  context.fill();
  context.stroke();
  context.fillStyle = palette.accent;
  context.beginPath();
  context.moveTo(-40, 110);
  context.lineTo(40, 110);
  context.lineTo(0, 48);
  context.closePath();
  context.fill();
  context.restore();
}

function drawNeuralNodes(context, centerX, centerY, timeSeconds, palette) {
  const nodes = 9;
  context.save();
  context.strokeStyle = `${palette.cool}88`;
  context.lineWidth = 3;
  for (let index = 0; index < nodes; index += 1) {
    const angle = (index / nodes) * Math.PI * 2 + timeSeconds * 0.18;
    const radius = 198 + Math.sin(timeSeconds * 1.3 + index) * 8;
    const x = centerX + Math.cos(angle) * radius;
    const y = centerY + Math.sin(angle) * radius * 0.85;
    context.beginPath();
    context.moveTo(centerX, centerY);
    context.lineTo(x, y);
    context.stroke();
    context.fillStyle = index % 2 ? palette.accent : palette.cool;
    context.beginPath();
    context.arc(x, y, 7 + (index % 3), 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

function drawMindSpotlight(context, scene, timeSeconds, palette) {
  const centerX = CINEMATIC_FRAME_WIDTH / 2;
  const centerY = CINEMATIC_FRAME_HEIGHT * 0.49;
  const prop = safeLabel(scene.prop, 'neural core', 40).toLocaleLowerCase();
  const rays = 20;
  context.save();
  context.translate(centerX, centerY);
  context.rotate(timeSeconds * 0.035);
  for (let index = 0; index < rays; index += 1) {
    const angle = (index / rays) * Math.PI * 2;
    context.strokeStyle = index % 2 ? `${palette.cool}16` : `${palette.accent}23`;
    context.lineWidth = index % 3 === 0 ? 4 : 2;
    context.beginPath();
    context.moveTo(Math.cos(angle) * 145, Math.sin(angle) * 145);
    context.lineTo(Math.cos(angle) * 310, Math.sin(angle) * 310);
    context.stroke();
  }
  context.restore();

  if (/clock|time|watch|ghadi|ghari/.test(prop)) {
    drawClock(context, centerX, centerY, timeSeconds, palette);
  } else if (/scale|balance|weigh|tarazu/.test(prop)) {
    drawBalance(context, centerX, centerY, timeSeconds, palette);
  } else {
    drawNeuralNodes(context, centerX, centerY, timeSeconds, palette);
    drawBrain(context, centerX, centerY, timeSeconds, palette);
  }

  context.fillStyle = '#fff1d2';
  context.textAlign = 'center';
  context.font = '700 27px Arial';
  context.fillText(safeLabel(scene.subject, 'THE BIG IDEA', 32).toLocaleUpperCase(), centerX, CINEMATIC_FRAME_HEIGHT * 0.77);
}

function drawTimelineReveal(context, scene, timeSeconds, durationSeconds, palette) {
  const width = CINEMATIC_FRAME_WIDTH;
  const height = CINEMATIC_FRAME_HEIGHT;
  const labels = Array.isArray(scene.steps) && scene.steps.length
    ? scene.steps.slice(0, 4)
    : ['NOTICE', 'CONNECT', 'UNDERSTAND', 'REVEAL'];
  while (labels.length < 4) labels.push(`STEP ${labels.length + 1}`);
  const progress = Math.max(0, Math.min(0.999, timeSeconds / durationSeconds));
  const activeStep = Math.floor(progress * 4);
  const firstY = height * 0.32;
  const cardHeight = 108;
  const gap = 37;

  context.save();
  context.strokeStyle = `${palette.cool}77`;
  context.lineWidth = 5;
  context.beginPath();
  context.moveTo(width * 0.2, firstY + 20);
  context.lineTo(width * 0.2, firstY + 3 * (cardHeight + gap) + cardHeight - 20);
  context.stroke();

  for (let index = 0; index < 4; index += 1) {
    const y = firstY + index * (cardHeight + gap);
    const active = index <= activeStep;
    context.shadowColor = active ? palette.accent : '#00000000';
    context.shadowBlur = active ? 21 : 0;
    context.fillStyle = active ? '#26313b' : '#121923';
    context.strokeStyle = active ? palette.accent : '#71809666';
    context.lineWidth = active ? 4 : 2;
    context.beginPath();
    context.roundRect(width * 0.16, y, width * 0.68, cardHeight, 20);
    context.fill();
    context.stroke();
    context.shadowBlur = 0;
    context.fillStyle = active ? palette.accent : '#85909a';
    context.beginPath();
    context.arc(width * 0.2, y + cardHeight / 2, 28, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#071019';
    context.font = '700 22px Arial';
    context.textAlign = 'center';
    context.fillText(String(index + 1), width * 0.2, y + cardHeight / 2 + 8);
    context.fillStyle = active ? '#fff1d2' : '#a9b0b8';
    context.textAlign = 'left';
    context.font = '700 28px Arial';
    context.fillText(safeLabel(labels[index], `STEP ${index + 1}`, 22).toLocaleUpperCase(), width * 0.29, y + cardHeight / 2 + 10);
  }
  context.restore();
}

export function renderVectorSceneFrame(scene, sceneIndex, timeSeconds, durationSeconds) {
  if (!scene || !SCENE_TYPE_SET.has(scene.sceneType)) {
    throw new Error('Vector scene type must be one of the supported storyboard types.');
  }
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0) {
    throw new Error('Vector scene index must be a non-negative integer.');
  }
  if (!Number.isFinite(timeSeconds) || timeSeconds < 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Vector scene time and duration must be valid positive values.');
  }
  const canvas = createCanvas(CINEMATIC_FRAME_WIDTH, CINEMATIC_FRAME_HEIGHT);
  const context = canvas.getContext('2d');
  const palette = PALETTES[sceneIndex % PALETTES.length];
  drawBackground(context, palette, timeSeconds);

  if (scene.sceneType === 'hero_silhouette') {
    drawHeroSilhouette(context, scene, timeSeconds, palette);
  } else if (scene.sceneType === 'split_comparison') {
    drawSplitComparison(context, scene, timeSeconds, palette);
  } else if (scene.sceneType === 'mind_spotlight') {
    drawMindSpotlight(context, scene, timeSeconds, palette);
  } else {
    drawTimelineReveal(context, scene, timeSeconds, durationSeconds, palette);
  }

  drawDust(context, sceneIndex, timeSeconds, palette);
  drawVignette(context);
  return canvas.toBuffer('image/jpeg', 82);
}

export async function createVectorSceneFrames({
  scene,
  sceneIndex,
  durationSeconds,
  workDirectory,
  frameRate = CINEMATIC_FRAME_RATE,
}) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Vector scene duration must be a positive finite number.');
  }
  if (!Number.isInteger(frameRate) || frameRate < 1 || frameRate > 24) {
    throw new Error('Vector scene frame rate must be an integer between 1 and 24.');
  }
  await mkdir(workDirectory, { recursive: true });
  const frameCount = Math.max(1, Math.ceil(durationSeconds * frameRate));
  const pattern = path.join(workDirectory, `vector-scene-${sceneIndex}-%06d.jpg`);
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    const timeSeconds = frameIndex / frameRate;
    const framePath = path.join(
      workDirectory,
      `vector-scene-${sceneIndex}-${String(frameIndex).padStart(6, '0')}.jpg`,
    );
    await writeFile(
      framePath,
      renderVectorSceneFrame(scene, sceneIndex, timeSeconds, durationSeconds),
    );
  }
  return { mediaPath: pattern, mediaType: 'frames', frameRate };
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

export async function createCinematicVisuals({
  script,
  durationSeconds,
  subtitleBeats,
  visualMood,
  workDirectory,
}) {
  await mkdir(workDirectory, { recursive: true });
  const storyScenes = await planCinematicScenes({ script, durationSeconds, visualMood });
  const scenes = [];
  for (const [sceneIndex, scene] of storyScenes.entries()) {
    const rendered = await createVectorSceneFrames({
      scene,
      sceneIndex,
      durationSeconds: scene.end - scene.start,
      workDirectory,
    });
    scenes.push({
      ...scene,
      ...rendered,
      cameraMotion: true,
    });
    global.gc?.();
  }
  return {
    scenes,
    captions: { cues: splitCaptionBeats(subtitleBeats) },
  };
}

export { createFallbackPlan, normalizeScenePlan, splitCaptionBeats };
