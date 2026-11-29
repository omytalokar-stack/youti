import fs from 'node:fs/promises';
import path from 'node:path';
import { Easing } from '@tweenjs/tween.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createNoise2D } from 'simplex-noise';
import { groupSubtitleBeats } from './subtitleTiming.js';

const WIDTH = 720;
const HEIGHT = 1280;
const FPS = 8;
const MAX_TEMP_FRAME_BYTES = 5_000_000;
const MAX_STORY_FRAMES = 192;
const FRAME_QUALITY = 24;
const SCENE_TRANSITION_SECONDS = 0.5;
const noiseBySeed = new Map();
let lastCompositionSequence = null;

export const CINEMATIC_FRAME_WIDTH = WIDTH;
export const CINEMATIC_FRAME_HEIGHT = HEIGHT;
export const CINEMATIC_FRAME_RATE = FPS;
export const CINEMATIC_MAX_FRAME_BYTES = MAX_TEMP_FRAME_BYTES;
export const CINEMATIC_COMPOSITIONS = Object.freeze([
  'mind_filter',
  'evidence_scale',
  'crowd_vs_one',
  'hidden_truth_spotlight',
  'stepping_stones',
  'dual_paths',
]);

const FALLBACK_PALETTES = [
  ['#081728', '#153D54', '#F3B94F'],
  ['#101A32', '#482B50', '#F4CB74'],
  ['#091C2D', '#1A5661', '#FFD475'],
  ['#101326', '#392B49', '#EFAB65'],
  ['#0C2033', '#2D5061', '#EFD18A'],
  ['#11192B', '#294867', '#F5B65D'],
];

const COMPOSITION_KEYWORDS = [
  {
    composition: 'mind_filter',
    patterns: [/\b(?:mind|brain|thought|thinking|focus|belief|attention)\b/i, /(?:dimaag|dimag|soch|mann|vichaar|vichar)/i],
  },
  {
    composition: 'evidence_scale',
    patterns: [/\b(?:evidence|proof|fact|balance|weigh|measure|compare)\b/i, /(?:saboot|pramaan|tathya|tolna|tarazu|sachchai)/i],
  },
  {
    composition: 'crowd_vs_one',
    patterns: [/\b(?:crowd|alone|everyone|people|society|popular|individual)\b/i, /(?:bheed|akela|akele|log|samaj|sabhi|duniya)/i],
  },
  {
    composition: 'hidden_truth_spotlight',
    patterns: [/\b(?:hidden|truth|secret|reveal|mask|discover|expose)\b/i, /(?:raaz|sach|chhupa|chupa|parda|asli|khulasa)/i],
  },
  {
    composition: 'stepping_stones',
    patterns: [/\b(?:progress|step|climb|rise|learn|goal|success|growth)\b/i, /(?:kadam|seekh|safalta|jeet|aage|upar|manzil|badho)/i],
  },
  {
    composition: 'dual_paths',
    patterns: [/\b(?:choice|choose|decision|option|path|trap|loop|versus|short-term|long-term)\b/i, /(?:chunav|chuno|faisla|raasta|rasta|jaal|phansa|vikalp|raahon)/i],
  },
];

const PREFERRED_COMPOSITION_ORDER = [
  'crowd_vs_one',
  'mind_filter',
  'hidden_truth_spotlight',
  'stepping_stones',
];

const safeNumber = (value, fallback = 0) => (
  Number.isFinite(Number(value)) ? Number(value) : fallback
);

function isValidBeat(beat, durationSeconds) {
  return beat
    && typeof beat.text === 'string'
    && beat.text.trim()
    && Number.isFinite(Number(beat.start))
    && Number.isFinite(Number(beat.end))
    && Number(beat.start) >= 0
    && Number(beat.end) > Number(beat.start)
    && Number(beat.end) <= durationSeconds + 0.25;
}

function getSceneCount(durationSeconds, requestedCount) {
  if (Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 4) {
    return requestedCount;
  }
  if (durationSeconds >= 18) return 4;
  return Math.min(4, Math.max(1, Math.ceil(durationSeconds / 4.5)));
}

function segmentIndexForTime(time, duration, sceneCount, totalFrames) {
  for (let index = 0; index < sceneCount; index += 1) {
    const start = Math.floor((totalFrames * index) / sceneCount) / FPS;
    const end = index === sceneCount - 1
      ? duration
      : Math.floor((totalFrames * (index + 1)) / sceneCount) / FPS;
    if (time >= start && (time < end || index === sceneCount - 1)) return index;
  }
  return sceneCount - 1;
}

export function createNarrationSegments(
  script,
  durationSeconds,
  subtitleBeats = [],
  requestedCount,
) {
  const cleanScript = String(script || '').replace(/\s+/g, ' ').trim();
  const duration = Number(durationSeconds);
  if (!cleanScript || !Number.isFinite(duration) || duration <= 0) return [];

  const words = cleanScript.split(' ');
  const sceneCount = getSceneCount(duration, requestedCount);
  if (words.length < sceneCount) {
    throw new Error(`The script needs at least ${sceneCount} words for ${sceneCount} story scenes`);
  }

  const totalFrames = Math.ceil(duration * FPS);
  if (totalFrames > MAX_STORY_FRAMES) {
    throw new Error(`Cinematic render exceeds the ${MAX_STORY_FRAMES}-frame limit`);
  }

  const beats = Array.isArray(subtitleBeats)
    ? subtitleBeats.filter((beat) => isValidBeat(beat, duration))
    : [];
  const narrationSlices = Array.from({ length: sceneCount }, (_, index) => {
    const wordStart = Math.floor((words.length * index) / sceneCount);
    const wordEnd = Math.floor((words.length * (index + 1)) / sceneCount);
    return words.slice(wordStart, wordEnd);
  });
  const beatWords = beats.flatMap((beat) => beat.text.trim().split(/\s+/));
  if (beats.length && beatWords.join(' ') === cleanScript) {
    const timedSlices = Array.from({ length: sceneCount }, () => []);
    for (const beat of beats) {
      const beatText = beat.text.trim().split(/\s+/);
      const wordDuration = (Number(beat.end) - Number(beat.start)) / beatText.length;
      beatText.forEach((word, wordIndex) => {
        const wordTime = Number(beat.start) + wordDuration * (wordIndex + 0.5);
        const sceneIndex = segmentIndexForTime(wordTime, duration, sceneCount, totalFrames);
        timedSlices[sceneIndex].push(word);
      });
    }
    if (timedSlices.every((slice) => slice.length > 0) && timedSlices.flat().join(' ') === cleanScript) {
      timedSlices.forEach((slice, index) => {
        narrationSlices[index] = slice;
      });
    }
  }
  const segments = [];

  for (let index = 0; index < sceneCount; index += 1) {
    const frameStart = Math.floor((totalFrames * index) / sceneCount);
    const frameEnd = Math.floor((totalFrames * (index + 1)) / sceneCount);
    const narrationSlice = narrationSlices[index].join(' ');
    const sceneStart = frameStart / FPS;
    const sceneEnd = index === sceneCount - 1 ? duration : frameEnd / FPS;
    const segmentBeats = beats.filter((beat) => {
      const midpoint = (Number(beat.start) + Number(beat.end)) / 2;
      return midpoint >= sceneStart && (midpoint < sceneEnd || index === sceneCount - 1);
    });

    segments.push({
      start: sceneStart,
      end: sceneEnd,
      narrationSlice,
      subtitleBeats: segmentBeats.map((beat) => ({
        start: Number(beat.start),
        end: Number(beat.end),
        text: beat.text.trim(),
      })),
    });
  }

  return segments;
}

function scoreCompositions(narrationSlice) {
  const text = String(narrationSlice || '');
  return COMPOSITION_KEYWORDS.map(({ composition, patterns }) => ({
    composition,
    score: patterns.reduce((total, pattern) => total + (pattern.test(text) ? 1 : 0), 0),
  }));
}

function hashString(value) {
  let hash = 2166136261;
  for (const character of String(value)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededRandom(seed) {
  let state = hashString(seed) || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function getNoise(seed) {
  const key = String(seed || 'dimag-cinematic');
  if (!noiseBySeed.has(key)) {
    if (noiseBySeed.size >= 12) noiseBySeed.delete(noiseBySeed.keys().next().value);
    noiseBySeed.set(key, createNoise2D(seededRandom(key)));
  }
  return noiseBySeed.get(key);
}

function seededTieBreak(seed, index, composition) {
  if (!seed) return 0;
  return (hashString(`${seed}:${index}:${composition}`) % 10000) / 1_000_000;
}

function assignUniqueCompositions(segments, seed = '', preferredCompositions = [], avoidSequence = null) {
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestAssignment = [];

  function search(index, used, assignment, totalScore) {
    if (index >= segments.length) {
      if (
        Array.isArray(avoidSequence) &&
        avoidSequence.length === assignment.length &&
        assignment.every((composition, sceneIndex) => composition === avoidSequence[sceneIndex])
      ) {
        return;
      }
      if (totalScore > bestScore) {
        bestScore = totalScore;
        bestAssignment = [...assignment];
      }
      return;
    }

    const preferred = preferredCompositions[index] || PREFERRED_COMPOSITION_ORDER[index];
    const scores = scoreCompositions(segments[index].narrationSlice)
      .sort((left, right) => (
        seededTieBreak(seed, index, right.composition) -
        seededTieBreak(seed, index, left.composition)
      ));
    for (const candidate of scores) {
      if (used.has(candidate.composition)) continue;
      const preferenceBonus = candidate.composition === preferred ? 2 : 0;
      const tieBreakBonus = seededTieBreak(seed, index, candidate.composition);
      used.add(candidate.composition);
      assignment.push(candidate.composition);
      search(index + 1, used, assignment, totalScore + (candidate.score * 10) + preferenceBonus + tieBreakBonus);
      assignment.pop();
      used.delete(candidate.composition);
    }
  }

  search(0, new Set(), [], 0);
  if (!bestAssignment.length && segments.length) {
    return assignUniqueCompositions(segments, `${seed}:alternate`, preferredCompositions, null);
  }
  return bestAssignment;
}

function getFallbackPalette(index, visualMood) {
  const mood = String(visualMood || '').toLowerCase();
  const offset = mood.includes('warm') || mood.includes('gold') ? 1 : 0;
  return [...FALLBACK_PALETTES[(index + offset) % FALLBACK_PALETTES.length]];
}

export function createFallbackPlan(script, durationSeconds, visualMood, subtitleBeats = [], sceneSeed = '') {
  const segments = createNarrationSegments(script, durationSeconds, subtitleBeats);
  const compositions = assignUniqueCompositions(segments, sceneSeed);
  return segments.map((segment, index) => ({
    ...segment,
    composition: compositions[index],
    backdrop: {
      colors: getFallbackPalette(index, visualMood),
      lightRays: true,
      particles: 16,
    },
  }));
}

export function selectSceneCompositionSequence(scenePlan, sceneSeed = '', previousSequence = null) {
  const preferred = scenePlan.map(({ composition }) => composition);
  return assignUniqueCompositions(scenePlan, sceneSeed, preferred, previousSequence);
}

function varySceneSequence(scenePlan, sceneSeed) {
  const compositions = selectSceneCompositionSequence(scenePlan, sceneSeed, lastCompositionSequence);
  lastCompositionSequence = compositions;
  return scenePlan.map((scene, index) => ({
    ...scene,
    composition: compositions[index],
  }));
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function normalizeSceneCode(
  candidate,
  script,
  durationSeconds,
  visualMood,
  subtitleBeats = [],
) {
  const segments = createNarrationSegments(script, durationSeconds, subtitleBeats);
  if (!Array.isArray(candidate) || candidate.length !== segments.length) return null;

  const usedCompositions = new Set();
  const usedPalettes = new Set();
  const normalized = [];

  for (let index = 0; index < segments.length; index += 1) {
    const scene = candidate[index];
    const expected = segments[index];
    if (!scene || typeof scene !== 'object') return null;
    if (!Number.isFinite(Number(scene.start)) || !Number.isFinite(Number(scene.end))) return null;
    if (Math.abs(Number(scene.start) - expected.start) > 0.03) return null;
    if (Math.abs(Number(scene.end) - expected.end) > 0.03) return null;
    if (scene.narrationSlice !== expected.narrationSlice) return null;
    if (!CINEMATIC_COMPOSITIONS.includes(scene.composition)) return null;
    if (usedCompositions.has(scene.composition)) return null;

    const colors = scene.backdrop?.colors;
    if (!Array.isArray(colors) || colors.length !== 3 || !colors.every(isHexColor)) return null;
    const paletteSignature = colors.map((color) => color.toUpperCase()).join(',');
    if (usedPalettes.has(paletteSignature)) return null;
    usedCompositions.add(scene.composition);
    usedPalettes.add(paletteSignature);
    normalized.push({
      ...expected,
      composition: scene.composition,
      backdrop: {
        colors: colors.map((color) => color.toUpperCase()),
        lightRays: true,
        particles: 16,
      },
    });
  }

  return normalized;
}

function rgba(hex, alpha) {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = (value >> 16) & 255;
  const green = (value >> 8) & 255;
  const blue = value & 255;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function createCameraMotion(localTime, sceneIndex, noise) {
  const entrance = 1 - Easing.Cubic.InOut(clamp01(localTime / 0.45));
  return {
    x: noise(localTime * 0.19, sceneIndex + 0.4) * 9,
    y: noise(sceneIndex + 2.8, localTime * 0.17) * 7,
    zoom: 1 + Math.sin(localTime * 0.4 + sceneIndex) * 0.006 + entrance * 0.035,
  };
}

function applyParallaxTransform(context, motion, depth) {
  const zoom = 1 + (motion.zoom - 1) * depth;
  context.translate(WIDTH / 2 + motion.x * depth, HEIGHT / 2 + motion.y * depth);
  context.scale(zoom, zoom);
  context.translate(-WIDTH / 2, -HEIGHT / 2);
}

function createSceneContext(scene, localTime, duration, sceneIndex, sceneSeed) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d');
  const colors = scene.backdrop.colors;
  const progress = Math.max(0, Math.min(1, localTime / Math.max(0.001, duration)));
  const noise = getNoise(sceneSeed);
  const motion = createCameraMotion(localTime, sceneIndex, noise);
  const sky = context.createLinearGradient(0, 0, WIDTH * 0.15, HEIGHT);
  sky.addColorStop(0, colors[0]);
  sky.addColorStop(0.56, colors[1]);
  sky.addColorStop(1, '#080D19');
  context.fillStyle = sky;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const glow = context.createRadialGradient(WIDTH * 0.62, HEIGHT * 0.4, 8, WIDTH * 0.62, HEIGHT * 0.4, HEIGHT * 0.75);
  glow.addColorStop(0, rgba(colors[2], 0.24));
  glow.addColorStop(1, rgba(colors[2], 0));
  context.fillStyle = glow;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const horizonAura = context.createRadialGradient(WIDTH * 0.52, HEIGHT * 0.51, 12, WIDTH * 0.52, HEIGHT * 0.51, 430);
  horizonAura.addColorStop(0, rgba(colors[2], 0.2));
  horizonAura.addColorStop(1, rgba(colors[2], 0));
  context.fillStyle = horizonAura;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  context.save();
  context.globalAlpha = 0.08;
  for (let cloud = 0; cloud < 4; cloud += 1) {
    const cloudX = (cloud * 211 + noise(localTime * 0.035, cloud + 0.3) * 80 + WIDTH) % WIDTH;
    const cloudY = 195 + cloud * 125 + noise(cloud + 2, localTime * 0.04) * 34;
    const cloudGradient = context.createRadialGradient(cloudX, cloudY, 8, cloudX, cloudY, 190);
    cloudGradient.addColorStop(0, rgba(colors[2], 0.34));
    cloudGradient.addColorStop(1, rgba(colors[1], 0));
    context.fillStyle = cloudGradient;
    context.fillRect(cloudX - 190, cloudY - 120, 380, 240);
  }
  context.restore();

  if (scene.backdrop.lightRays) {
    context.save();
    context.globalAlpha = 0.08;
    context.fillStyle = colors[2];
    for (let index = 0; index < 5; index += 1) {
      const shift = noise(localTime * 0.08 + index, index * 0.7) * 48;
      context.beginPath();
      context.moveTo(420 + index * 36 + shift, 0);
      context.lineTo(500 + index * 42 + shift, 0);
      context.lineTo(310 + index * 22, HEIGHT);
      context.lineTo(245 + index * 20, HEIGHT);
      context.closePath();
      context.fill();
    }
    context.restore();
  }

  return { canvas, context, colors, progress, motion, noise };
}

function drawFarArchitecture(context, composition, colors, localTime, motion, noise) {
  context.save();
  applyParallaxTransform(context, motion, 0.3);
  context.globalAlpha = 0.58;
  const drift = noise(localTime * 0.025, 5.2) * 14;
  const ridge = context.createLinearGradient(0, 410, 0, 900);
  ridge.addColorStop(0, '#183044');
  ridge.addColorStop(1, '#091520');
  context.fillStyle = ridge;
  context.beginPath();
  context.moveTo(0, 735);
  context.lineTo(90, 590 + drift);
  context.lineTo(205, 710);
  context.lineTo(344, 500 - drift);
  context.lineTo(470, 690);
  context.lineTo(602, 555 + drift);
  context.lineTo(WIDTH, 725);
  context.lineTo(WIDTH, 930);
  context.lineTo(0, 930);
  context.closePath();
  context.fill();

  context.strokeStyle = rgba(colors[2], 0.14);
  context.lineWidth = 3;
  if (composition === 'mind_filter') {
    for (let arch = 0; arch < 3; arch += 1) {
      context.beginPath();
      context.ellipse(340 + arch * 18, 660, 200 + arch * 56, 235 + arch * 24, 0, Math.PI, Math.PI * 2);
      context.stroke();
    }
  } else if (composition === 'evidence_scale' || composition === 'hidden_truth_spotlight') {
    context.fillStyle = '#0A1723';
    for (const x of [44, 626]) {
      context.fillRect(x, 365, 46, 410);
      context.beginPath();
      context.moveTo(x - 30, 365);
      context.lineTo(x + 23, 292);
      context.lineTo(x + 76, 365);
      context.closePath();
      context.fill();
    }
    context.beginPath();
    context.arc(360, 373, 280, Math.PI, Math.PI * 2);
    context.stroke();
  } else if (composition === 'crowd_vs_one' || composition === 'dual_paths') {
    context.fillStyle = '#09141E';
    context.beginPath();
    context.moveTo(0, 724);
    context.lineTo(170, 590);
    context.lineTo(293, 730);
    context.lineTo(483, 564);
    context.lineTo(WIDTH, 735);
    context.lineTo(WIDTH, 895);
    context.lineTo(0, 895);
    context.closePath();
    context.fill();
  } else {
    context.fillStyle = '#0A1924';
    for (let step = 0; step < 5; step += 1) {
      const x = 70 + step * 137;
      const y = 735 - step * 52;
      context.fillRect(x, y, 108, 168 + step * 24);
      context.fillRect(x - 12, y - 10, 132, 16);
    }
  }
  context.restore();
}

function drawForegroundPolish(context, colors, localTime, motion, noise, sceneIndex) {
  context.save();
  applyParallaxTransform(context, motion, 1.6);
  context.globalAlpha = 0.75;
  for (let index = 0; index < 7; index += 1) {
    const x = (index * 137 + noise(localTime * 0.045 + index, sceneIndex + 1) * 85 + WIDTH) % WIDTH;
    const y = (index * 193 - localTime * (7 + index % 4) + HEIGHT * 2) % HEIGHT;
    const radius = 16 + (index % 3) * 12;
    const bokeh = context.createRadialGradient(
      x - radius * 0.22,
      y - radius * 0.22,
      1,
      x,
      y,
      radius,
    );
    bokeh.addColorStop(0, rgba(colors[2], 0.28));
    bokeh.addColorStop(0.55, rgba(colors[2], 0.1));
    bokeh.addColorStop(1, rgba(colors[2], 0));
    context.fillStyle = bokeh;
    context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    context.globalAlpha = 0.2;
    context.beginPath();
    context.strokeStyle = '#FFF0C8';
    context.lineWidth = 2;
    context.arc(x, y, radius * 0.74, 0, Math.PI * 2);
    context.stroke();
    context.globalAlpha = 0.75;
  }

  context.globalAlpha = 0.4;
  for (let index = 0; index < 20; index += 1) {
    const drift = noise(index * 0.2, localTime * 0.12 + sceneIndex) * 24;
    const x = (index * 83 + drift + WIDTH) % WIDTH;
    const y = (index * 109 - localTime * (12 + index % 5) + HEIGHT * 2) % HEIGHT;
    context.beginPath();
    context.fillStyle = index % 4 === 0 ? '#FFE7A6' : colors[2];
    context.arc(x, y, 1 + (index % 3) * 0.6, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

function drawCinematicVignette(context) {
  const vignette = context.createRadialGradient(WIDTH / 2, HEIGHT / 2, 250, WIDTH / 2, HEIGHT / 2, 850);
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
  vignette.addColorStop(0.72, 'rgba(0, 0, 0, 0.12)');
  vignette.addColorStop(1, 'rgba(0, 0, 0, 0.56)');
  context.fillStyle = vignette;
  context.fillRect(0, 0, WIDTH, HEIGHT);
}

function drawGlow(context, x, y, radius, color, alpha = 0.42) {
  const glow = context.createRadialGradient(x, y, 0, x, y, radius);
  glow.addColorStop(0, rgba(color, alpha));
  glow.addColorStop(1, rgba(color, 0));
  context.fillStyle = glow;
  context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function drawProfileHead(context, colors) {
  const x = 225;
  const y = 630;
  const head = context.createLinearGradient(70, 260, 440, 900);
  head.addColorStop(0, '#1A3346');
  head.addColorStop(1, '#07131F');
  context.fillStyle = head;
  context.beginPath();
  context.moveTo(x - 138, y - 245);
  context.bezierCurveTo(x - 10, y - 365, x + 157, y - 300, x + 167, y - 155);
  context.lineTo(x + 156, y - 70);
  context.lineTo(x + 225, y - 20);
  context.lineTo(x + 173, y + 22);
  context.lineTo(x + 189, y + 70);
  context.lineTo(x + 140, y + 92);
  context.lineTo(x + 129, y + 186);
  context.lineTo(x + 48, y + 247);
  context.lineTo(x - 137, y + 221);
  context.bezierCurveTo(x - 225, y + 152, x - 247, y - 93, x - 138, y - 245);
  context.closePath();
  context.fill();

  context.fillStyle = '#0A1721';
  context.beginPath();
  context.moveTo(x - 20, y + 160);
  context.lineTo(x + 32, y + 220);
  context.lineTo(x + 85, y + 164);
  context.lineTo(x + 226, y + 194);
  context.lineTo(x + 296, y + 401);
  context.lineTo(x - 265, y + 401);
  context.lineTo(x - 217, y + 246);
  context.closePath();
  context.fill();

  const nodes = [
    [142, 470], [215, 403], [286, 482], [159, 579], [254, 618],
    [119, 704], [214, 766], [312, 706], [327, 566],
  ];
  context.lineWidth = 3;
  context.strokeStyle = rgba(colors[2], 0.35);
  for (let index = 0; index < nodes.length; index += 1) {
    for (let next = index + 1; next < nodes.length; next += 1) {
      const distance = Math.hypot(nodes[index][0] - nodes[next][0], nodes[index][1] - nodes[next][1]);
      if (distance < 150) {
        context.beginPath();
        context.moveTo(nodes[index][0], nodes[index][1]);
        context.lineTo(nodes[next][0], nodes[next][1]);
        context.stroke();
      }
    }
  }
  nodes.forEach(([nodeX, nodeY], index) => {
    drawGlow(context, nodeX, nodeY, 38, colors[2], 0.18);
    context.beginPath();
    context.fillStyle = index % 3 === 0 ? '#FFE8A2' : colors[2];
    context.arc(nodeX, nodeY, index % 3 === 0 ? 7 : 5, 0, Math.PI * 2);
    context.fill();
  });
  context.strokeStyle = rgba(colors[2], 0.38);
  context.lineWidth = 3;
  for (let fold = 0; fold < 4; fold += 1) {
    context.beginPath();
    context.moveTo(96 + fold * 24, 510 + fold * 8);
    context.bezierCurveTo(170 + fold * 12, 432 + fold * 19, 278 - fold * 7, 485 + fold * 24, 321 - fold * 25, 551 + fold * 18);
    context.bezierCurveTo(283 - fold * 18, 601 + fold * 17, 180 + fold * 5, 613 + fold * 9, 118 + fold * 9, 662 + fold * 8);
    context.stroke();
  }
}

function drawMindFilter(context, colors, localTime) {
  drawGlow(context, 265, 620, 420, colors[2], 0.14);
  drawProfileHead(context, colors);

  const funnel = context.createLinearGradient(430, 500, 610, 700);
  funnel.addColorStop(0, rgba(colors[2], 0.75));
  funnel.addColorStop(1, rgba(colors[2], 0.04));
  context.fillStyle = funnel;
  context.beginPath();
  context.moveTo(625, 420);
  context.lineTo(625, 815);
  context.lineTo(427, 680);
  context.lineTo(427, 552);
  context.closePath();
  context.fill();
  context.strokeStyle = rgba(colors[2], 0.85);
  context.lineWidth = 5;
  context.beginPath();
  context.moveTo(625, 420);
  context.lineTo(427, 552);
  context.lineTo(427, 680);
  context.lineTo(625, 815);
  context.stroke();

  for (let index = 0; index < 4; index += 1) {
    const travel = (localTime * 105 + index * 128) % 310;
    const x = 685 - travel;
    const y = 516 + index * 54;
    drawGlow(context, x, y, 42, colors[2], 0.25);
    context.save();
    context.translate(x, y);
    context.rotate(Math.sin(localTime + index) * 0.12);
    context.fillStyle = '#FFE6A1';
    context.fillRect(-18, -12, 36, 24);
    context.restore();
  }

  for (let index = 0; index < 3; index += 1) {
    const travel = (localTime * 70 + index * 150) % 280;
    const x = 668 - travel;
    const y = 448 + index * 128;
    context.fillStyle = '#55606B';
    context.save();
    context.translate(x, y);
    context.rotate(0.35 + Math.sin(localTime * 2 + index) * 0.18);
    context.fillRect(-20, -17, 40, 34);
    context.restore();
    context.strokeStyle = rgba('#AEB5BC', 0.68);
    context.lineWidth = 4;
    context.beginPath();
    context.moveTo(420, y - 16);
    context.lineTo(390, y - 40);
    context.stroke();
  }
}

function drawHourglass(context, x, y, scale, color, localTime) {
  const phase = (localTime % 2) / 2;
  context.save();
  context.translate(x, y);
  context.scale(scale, scale);
  drawGlow(context, 0, 0, 75, color, 0.18);
  context.fillStyle = rgba(color, 0.62);
  context.beginPath();
  context.moveTo(-22, -42);
  context.lineTo(22, -42);
  context.lineTo(5, -4);
  context.lineTo(5, 6);
  context.lineTo(22, 42);
  context.lineTo(-22, 42);
  context.lineTo(-5, 6);
  context.lineTo(-5, -4);
  context.closePath();
  context.fill();
  context.strokeStyle = '#F8E2AC';
  context.lineWidth = 5;
  context.stroke();
  context.fillStyle = '#FFE4A0';
  context.beginPath();
  context.moveTo(-16, -31);
  context.lineTo(16, -31);
  context.lineTo(0, -7);
  context.closePath();
  context.fill();
  context.beginPath();
  context.moveTo(-16, 33);
  context.lineTo(16, 33);
  context.lineTo(0, 8 + phase * 19);
  context.closePath();
  context.fill();
  context.beginPath();
  context.arc(0, -2 + phase * 12, 3, 0, Math.PI * 2);
  context.fill();
  context.restore();
}

function drawEvidenceScale(context, colors, localTime) {
  const pivotX = WIDTH / 2;
  const pivotY = 480;
  const angle = Math.sin(localTime * 1.25) * 0.075;
  const leftX = pivotX - Math.cos(angle) * 235;
  const leftY = pivotY + Math.sin(angle) * 235;
  const rightX = pivotX + Math.cos(angle) * 235;
  const rightY = pivotY - Math.sin(angle) * 235;
  const bowlOffset = Math.sin(localTime * 1.5) * 10;

  drawGlow(context, leftX, leftY + 205, 150, colors[2], 0.2);
  drawGlow(context, rightX, rightY + 205, 150, '#75D8E6', 0.2);
  context.fillStyle = '#172C3C';
  context.beginPath();
  context.moveTo(pivotX - 40, 1120);
  context.lineTo(pivotX + 40, 1120);
  context.lineTo(pivotX + 12, 506);
  context.lineTo(pivotX - 12, 506);
  context.closePath();
  context.fill();
  context.fillStyle = rgba(colors[2], 0.8);
  context.beginPath();
  context.moveTo(pivotX - 190, 1130);
  context.quadraticCurveTo(pivotX, 1070, pivotX + 190, 1130);
  context.lineTo(pivotX + 170, 1167);
  context.lineTo(pivotX - 170, 1167);
  context.closePath();
  context.fill();

  context.save();
  context.translate(pivotX, pivotY);
  context.rotate(-angle);
  const beam = context.createLinearGradient(-250, 0, 250, 0);
  beam.addColorStop(0, '#86DCE8');
  beam.addColorStop(0.5, '#F8D27D');
  beam.addColorStop(1, '#F4B95F');
  context.strokeStyle = beam;
  context.lineWidth = 17;
  context.lineCap = 'round';
  context.beginPath();
  context.moveTo(-245, 0);
  context.lineTo(245, 0);
  context.stroke();
  context.restore();

  [[leftX, leftY, '#78D9E5'], [rightX, rightY, colors[2]]].forEach(([x, y, color], index) => {
    const sway = index === 0 ? bowlOffset : -bowlOffset;
    context.strokeStyle = rgba('#F5D99A', 0.75);
    context.lineWidth = 6;
    for (const side of [-1, 1]) {
      const startX = x + side * 87;
      const endX = x + side * 72;
      context.beginPath();
      context.moveTo(startX, y + 5);
      context.lineTo(endX, y + 177 + sway);
      context.stroke();
      for (let link = 1; link < 8; link += 1) {
        const ratio = link / 8;
        const linkX = startX + (endX - startX) * ratio;
        const linkY = y + 5 + (172 + sway) * ratio;
        context.beginPath();
        context.ellipse(linkX, linkY, 4, 7, 0.2 * side, 0, Math.PI * 2);
        context.stroke();
      }
    }
    context.fillStyle = rgba(color, 0.27);
    context.strokeStyle = color;
    context.lineWidth = 5;
    context.beginPath();
    context.ellipse(x, y + 184 + sway, 105, 28, 0, 0, Math.PI);
    context.closePath();
    context.fill();
    context.stroke();
    drawGlow(context, x, y + 120 + sway, 86, color, 0.25);
    context.beginPath();
    context.fillStyle = color;
    context.arc(x, y + 120 + sway, 45, 0, Math.PI * 2);
    context.fill();
  });

  context.fillStyle = '#F9E7BB';
  context.beginPath();
  context.arc(pivotX, pivotY, 32, 0, Math.PI * 2);
  context.fill();
  drawHourglass(context, 618, 1000, 0.74, colors[2], localTime);
  drawArticulatedHero(context, 132, 1128, 0.62, '#C7D7D9', localTime, false);
}

function drawCrowdFigure(context, x, groundY, scale, color, highlighted = false, localTime = 0) {
  const headRadius = 21 * scale;
  const bodyWidth = 66 * scale;
  const bodyHeight = 126 * scale;
  const sway = Math.sin(localTime * 1.4 + x * 0.03) * 3 * scale;
  context.fillStyle = 'rgba(0, 0, 0, 0.38)';
  context.beginPath();
  context.ellipse(x, groundY + 4 * scale, 48 * scale, 11 * scale, 0, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = color;
  context.beginPath();
  context.arc(x + sway, groundY - bodyHeight - headRadius, headRadius, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.moveTo(x - bodyWidth / 2 + sway, groundY - bodyHeight);
  context.quadraticCurveTo(x + sway, groundY - bodyHeight - 22 * scale, x + bodyWidth / 2 + sway, groundY - bodyHeight);
  context.lineTo(x + bodyWidth * 0.68, groundY - 5 * scale);
  context.lineTo(x + 16 * scale, groundY - 4 * scale);
  context.lineTo(x + 9 * scale, groundY + 37 * scale);
  context.lineTo(x - 10 * scale, groundY + 37 * scale);
  context.lineTo(x - 17 * scale, groundY - 4 * scale);
  context.lineTo(x - bodyWidth * 0.68, groundY - 5 * scale);
  context.closePath();
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = 9 * scale;
  context.lineCap = 'round';
  context.beginPath();
  context.moveTo(x - bodyWidth * 0.4 + sway, groundY - bodyHeight + 20 * scale);
  context.lineTo(x - bodyWidth * 0.8, groundY - bodyHeight + 77 * scale);
  context.moveTo(x + bodyWidth * 0.4 + sway, groundY - bodyHeight + 20 * scale);
  context.lineTo(x + bodyWidth * 0.8, groundY - bodyHeight + 68 * scale);
  context.moveTo(x - 9 * scale, groundY + 28 * scale);
  context.lineTo(x - 26 * scale, groundY + 55 * scale);
  context.moveTo(x + 9 * scale, groundY + 28 * scale);
  context.lineTo(x + 26 * scale, groundY + 55 * scale);
  context.stroke();
  if (highlighted) {
    context.strokeStyle = '#FFE5A0';
    context.lineWidth = 4 * scale;
    context.beginPath();
    context.ellipse(x + sway, groundY - bodyHeight - headRadius, headRadius + 2, headRadius + 2, 0, 0, Math.PI * 2);
    context.stroke();
  }
}

function drawArticulatedHero(context, x, groundY, scale, color, localTime, reaching = true) {
  const bounce = Easing.Back.Out(clamp01((localTime % 1.8) / 1.8));
  const bob = Math.sin(localTime * 2.2) * 4 * scale;
  const headY = groundY - 84 * scale - bob;
  context.fillStyle = 'rgba(0, 0, 0, 0.34)';
  context.beginPath();
  context.ellipse(x, groundY + 3 * scale, 38 * scale, 9 * scale, 0, 0, Math.PI * 2);
  context.fill();
  drawGlow(context, x, headY + 40 * scale, 72 * scale, color, 0.14);
  context.fillStyle = color;
  context.beginPath();
  context.arc(x, headY, 16 * scale, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.moveTo(x - 21 * scale, headY + 22 * scale);
  context.quadraticCurveTo(x, headY + 8 * scale, x + 21 * scale, headY + 22 * scale);
  context.lineTo(x + 31 * scale, groundY - 10 * scale);
  context.quadraticCurveTo(x, groundY + 3 * scale, x - 31 * scale, groundY - 10 * scale);
  context.closePath();
  context.fill();

  const armLift = reaching ? (22 + bounce * 22) * scale : 8 * scale;
  context.strokeStyle = color;
  context.lineWidth = 8 * scale;
  context.lineCap = 'round';
  context.beginPath();
  context.moveTo(x - 15 * scale, headY + 30 * scale);
  context.lineTo(x - 35 * scale, headY + 58 * scale);
  context.lineTo(x - 47 * scale, headY + 69 * scale);
  context.moveTo(x + 15 * scale, headY + 30 * scale);
  context.lineTo(x + 34 * scale, headY + 52 * scale - armLift);
  context.lineTo(x + 46 * scale, headY + 57 * scale - armLift);
  context.moveTo(x - 9 * scale, groundY - 11 * scale);
  context.lineTo(x - 22 * scale, groundY + 23 * scale);
  context.moveTo(x + 9 * scale, groundY - 11 * scale);
  context.lineTo(x + 22 * scale, groundY + 23 * scale);
  context.stroke();
  context.strokeStyle = rgba('#FFF1C7', 0.72);
  context.lineWidth = 2 * scale;
  context.beginPath();
  context.moveTo(x - 15 * scale, headY + 30 * scale);
  context.quadraticCurveTo(x, headY + 20 * scale, x + 15 * scale, headY + 30 * scale);
  context.stroke();
}

function drawCrowdVsOne(context, colors, progress, localTime) {
  const easedProgress = Easing.Cubic.InOut(clamp01(progress));
  const horizon = 520;
  const sunX = 526;
  const sunY = 472;
  drawGlow(context, sunX, sunY, 290, colors[2], 0.48);
  const sun = context.createRadialGradient(sunX, sunY, 5, sunX, sunY, 180);
  sun.addColorStop(0, '#FFF3C9');
  sun.addColorStop(1, rgba(colors[2], 0));
  context.fillStyle = sun;
  context.beginPath();
  context.arc(sunX, sunY, 180, 0, Math.PI * 2);
  context.fill();

  context.fillStyle = '#101B27';
  context.beginPath();
  context.moveTo(360, HEIGHT);
  context.lineTo(466, horizon);
  context.lineTo(574, horizon);
  context.lineTo(720, HEIGHT);
  context.closePath();
  context.fill();
  context.strokeStyle = rgba(colors[2], 0.58);
  context.lineWidth = 6;
  context.beginPath();
  context.moveTo(414, HEIGHT);
  context.lineTo(500, horizon + 38);
  context.moveTo(618, HEIGHT);
  context.lineTo(550, horizon + 38);
  context.stroke();

  for (let index = 0; index < 10; index += 1) {
    const x = 25 + index * 48;
    const scale = 0.74 + (index % 4) * 0.1;
    const offset = Math.sin(localTime * 0.8 + index) * 4;
    drawCrowdFigure(context, x, 1085 + offset, scale, index % 3 === 0 ? '#152431' : '#1D2A36', false, localTime);
  }

  const heroX = 496 + easedProgress * 92;
  const heroGround = 1040 - easedProgress * 205;
  drawGlow(context, heroX, 846 - easedProgress * 218, 210, colors[2], 0.34);
  drawCrowdFigure(context, heroX, heroGround, 1.38, '#F8D17A', true, localTime);
  context.strokeStyle = rgba('#FFE6A2', 0.34);
  context.lineWidth = 2;
  for (let index = 0; index < 6; index += 1) {
    context.beginPath();
    context.moveTo(500 + index * 12, 520);
    context.lineTo(470 + index * 18, 900);
    context.stroke();
  }
}

function drawKey(context, x, y, size, color) {
  context.save();
  context.translate(x, y);
  context.rotate(-0.15);
  context.strokeStyle = color;
  context.lineWidth = 13;
  context.lineCap = 'round';
  context.beginPath();
  context.arc(-14 * size, 0, 26 * size, 0, Math.PI * 2);
  context.moveTo(10 * size, 0);
  context.lineTo(74 * size, 0);
  context.lineTo(74 * size, 23 * size);
  context.moveTo(52 * size, 0);
  context.lineTo(52 * size, 17 * size);
  context.stroke();
  context.restore();
}

function drawHiddenTruth(context, colors, localTime) {
  context.fillStyle = 'rgba(4, 8, 14, 0.22)';
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.strokeStyle = '#273444';
  context.lineWidth = 22;
  const walls = [
    [0, 300, 235, 300], [365, 300, 720, 300], [235, 300, 235, 520],
    [480, 300, 480, 540], [235, 520, 430, 520], [565, 520, 720, 520],
    [0, 760, 155, 760], [315, 760, 565, 760], [155, 760, 155, 980],
    [565, 760, 565, 1010], [155, 980, 380, 980], [490, 1010, 720, 1010],
  ];
  walls.forEach(([x1, y1, x2, y2]) => {
    context.beginPath();
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    context.stroke();
  });
  const targetX = 355 + Math.sin(localTime * 0.55) * 72;
  const targetY = 877;
  const sweepAngle = localTime * 0.62 - 0.9;
  context.save();
  context.globalAlpha = 0.2;
  context.fillStyle = colors[2];
  context.beginPath();
  context.moveTo(360, 185);
  context.lineTo(360 + Math.cos(sweepAngle - 0.32) * 1000, 185 + Math.sin(sweepAngle - 0.32) * 1000);
  context.lineTo(360 + Math.cos(sweepAngle + 0.32) * 1000, 185 + Math.sin(sweepAngle + 0.32) * 1000);
  context.closePath();
  context.fill();
  context.restore();

  const spotlight = context.createRadialGradient(targetX, targetY, 4, targetX, targetY, 230);
  spotlight.addColorStop(0, rgba('#FFF0B7', 0.72));
  spotlight.addColorStop(0.42, rgba(colors[2], 0.3));
  spotlight.addColorStop(1, rgba(colors[2], 0));
  context.fillStyle = spotlight;
  context.fillRect(targetX - 230, targetY - 230, 460, 460);
  drawGlow(context, targetX, targetY, 155, colors[2], 0.48);
  drawArticulatedHero(context, targetX - 142, targetY + 92, 0.62, '#AFC2CB', localTime, true);
  drawKey(context, targetX - 30, targetY + 10, 1.25, '#FFE6A2');

  context.strokeStyle = rgba('#F4D591', 0.58);
  context.lineWidth = 5;
  context.beginPath();
  context.arc(targetX, targetY, 156, 0.1, Math.PI * 1.8);
  context.stroke();
}

function drawSteppingStones(context, colors, progress, localTime) {
  const easedProgress = Easing.Cubic.InOut(clamp01(progress));
  const steps = [];
  for (let index = 0; index < 6; index += 1) {
    const x = 70 + index * 104;
    const y = 1000 - index * 142;
    steps.push({ x, y });
    const depth = 60;
    const top = context.createLinearGradient(x, y - 88, x + 135, y + 35);
    top.addColorStop(0, index % 2 === 0 ? '#355368' : '#29465D');
    top.addColorStop(1, '#14283A');
    context.fillStyle = top;
    context.beginPath();
    context.moveTo(x, y - 88);
    context.lineTo(x + 128, y - 88);
    context.lineTo(x + 165, y - 47);
    context.lineTo(x + 34, y - 47);
    context.closePath();
    context.fill();
    context.fillStyle = '#142534';
    context.beginPath();
    context.moveTo(x + 34, y - 47);
    context.lineTo(x + 165, y - 47);
    context.lineTo(x + 165, y + depth);
    context.lineTo(x + 34, y + depth);
    context.closePath();
    context.fill();
    context.strokeStyle = rgba(colors[2], 0.4);
    context.lineWidth = 3;
    context.stroke();
  }

  const stepPosition = easedProgress * (steps.length - 1);
  const fromIndex = Math.floor(stepPosition);
  const toIndex = Math.min(steps.length - 1, fromIndex + 1);
  const fraction = stepPosition - fromIndex;
  const spring = Easing.Back.Out(clamp01((localTime % 1.2) / 1.2));
  const from = steps[fromIndex];
  const to = steps[toIndex];
  const orbX = from.x + 82 + (to.x - from.x) * fraction;
  const orbY = from.y - 112 + (to.y - from.y) * fraction - Math.max(0, spring - 1) * 22;
  for (let index = 0; index < 6; index += 1) {
    const trailX = orbX - index * 37;
    const trailY = orbY + index * 48 + Math.sin(localTime * 2 + index) * 12;
    context.beginPath();
    context.fillStyle = rgba(colors[2], 0.62 - index * 0.08);
    context.arc(trailX, trailY, 5 - index * 0.45, 0, Math.PI * 2);
    context.fill();
  }
  drawGlow(context, orbX, orbY, 120, colors[2], 0.45);
  const orb = context.createRadialGradient(orbX - 13, orbY - 16, 3, orbX, orbY, 41);
  orb.addColorStop(0, '#FFF7D8');
  orb.addColorStop(0.42, '#FFD578');
  orb.addColorStop(1, '#C77932');
  context.fillStyle = orb;
  context.beginPath();
  context.arc(orbX, orbY, 40, 0, Math.PI * 2);
  context.fill();
  drawArticulatedHero(context, orbX, orbY + 20, 0.52, '#FFF0C1', localTime, true);
}

function drawDualPaths(context, colors, progress, localTime) {
  const easedProgress = Easing.Cubic.InOut(clamp01(progress));
  const mountain = context.createLinearGradient(350, 460, 640, 800);
  mountain.addColorStop(0, '#48677B');
  mountain.addColorStop(1, '#12263A');
  context.fillStyle = mountain;
  context.beginPath();
  context.moveTo(320, 770);
  context.lineTo(470, 450);
  context.lineTo(545, 580);
  context.lineTo(610, 492);
  context.lineTo(720, 815);
  context.closePath();
  context.fill();
  drawGlow(context, 562, 470, 265, colors[2], 0.4);

  context.fillStyle = '#0A1522';
  context.fillRect(0, 820, WIDTH, 460);
  context.lineCap = 'round';
  context.strokeStyle = '#39414A';
  context.lineWidth = 126;
  context.beginPath();
  context.moveTo(360, 1270);
  context.bezierCurveTo(340, 1080, 130, 1020, 150, 870);
  context.bezierCurveTo(166, 754, 315, 765, 329, 891);
  context.stroke();
  context.strokeStyle = '#8A5E4A';
  context.lineWidth = 9;
  context.beginPath();
  context.arc(241, 878, 96, 0.3, Math.PI * 1.8);
  context.stroke();

  context.strokeStyle = '#D8C48F';
  context.lineWidth = 96;
  context.beginPath();
  context.moveTo(360, 1270);
  context.bezierCurveTo(394, 1060, 465, 960, 463, 815);
  context.bezierCurveTo(459, 705, 525, 649, 568, 585);
  context.stroke();
  context.strokeStyle = rgba(colors[2], 0.85);
  context.lineWidth = 7;
  context.beginPath();
  context.moveTo(360, 1270);
  context.bezierCurveTo(394, 1060, 465, 960, 463, 815);
  context.bezierCurveTo(459, 705, 525, 649, 568, 585);
  context.stroke();

  for (let index = 0; index < 5; index += 1) {
    const x = 445 + index * 25;
    const y = 911 - index * 55;
    context.strokeStyle = rgba('#F6D991', 0.48);
    context.lineWidth = 5;
    context.beginPath();
    context.moveTo(x - 55, y + 28);
    context.lineTo(x + 54, y - 25);
    context.stroke();
  }

  const markerX = 360 + 112 * easedProgress;
  const markerY = 1200 - 530 * easedProgress;
  drawGlow(context, markerX, markerY, 105, colors[2], 0.55);
  context.fillStyle = '#FFF1C7';
  context.beginPath();
  context.arc(markerX, markerY, 19, 0, Math.PI * 2);
  context.fill();
  drawArticulatedHero(context, markerX, markerY + 36, 0.55, '#F7E5B5', localTime, true);
  context.strokeStyle = rgba(colors[2], 0.62);
  context.lineWidth = 3;
  context.beginPath();
  context.arc(241, 878, 115 + Math.sin(localTime * 2) * 6, 0, Math.PI * 2);
  context.stroke();
}

export function normalizeHookText(text, maxCharacters = 26) {
  const raw = String(text || '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/(?:\.{3}|…)+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleUpperCase();
  if (!raw) return '';
  const limit = Math.max(1, Math.floor(maxCharacters));
  const accepted = [];
  for (const word of raw.split(' ').slice(0, 4)) {
    const candidate = accepted.length ? `${accepted.join(' ')} ${word}` : word;
    if (Array.from(candidate).length <= limit) {
      accepted.push(word);
    } else if (!accepted.length) {
      return Array.from(word).slice(0, limit).join('');
    } else {
      break;
    }
  }
  return accepted.join(' ');
}

function drawHookBanner(context, text) {
  const hook = normalizeHookText(text).toLocaleUpperCase();
  if (!hook) return;
  context.save();
  const words = hook.split(/\s+/u);
  let fontSize = 46;
  let lines = [hook];
  for (let candidateSize = 54; candidateSize >= 46; candidateSize -= 2) {
    context.font = `bold ${candidateSize}px Arial`;
    const candidateLines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && context.measureText(candidate).width > 590) {
        candidateLines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) candidateLines.push(line);
    if (candidateLines.length <= 2) {
      fontSize = candidateSize;
      lines = candidateLines;
      break;
    }
  }
  context.font = `bold ${fontSize}px Arial`;
  const height = 50 + lines.length * 52;
  const top = 72;
  context.fillStyle = 'rgba(5, 11, 19, 0.78)';
  context.strokeStyle = 'rgba(255, 215, 126, 0.66)';
  context.lineWidth = 3;
  context.beginPath();
  context.roundRect(35, top, 650, height, 24);
  context.fill();
  context.stroke();
  context.fillStyle = '#FFE600';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  lines.forEach((line, index) => {
    context.fillText(line, WIDTH / 2, top + 25 + 52 * (index + 0.5), 590);
  });
  context.restore();
}

function drawCaption(context, cue, storyTime) {
  const words = Array.isArray(cue?.words) && cue.words.length
    ? cue.words
    : String(cue?.text || '').trim().split(/\s+/u).filter(Boolean).map((text) => ({ text }));
  if (!words.length) return;

  context.save();
  context.font = 'bold 58px Arial';
  const gap = 18;
  const lines = [];
  let line = [];
  let lineWidth = 0;
  for (const word of words) {
    const width = context.measureText(word.text).width;
    const nextWidth = line.length ? lineWidth + gap + width : width;
    if (line.length && nextWidth > 640) {
      lines.push(line);
      line = [];
      lineWidth = 0;
    }
    line.push({ ...word, width });
    lineWidth = line.length === 1 ? width : lineWidth + gap + width;
  }
  if (line.length) lines.push(line);

  const lineHeight = 68;
  const height = lines.length * lineHeight + 42;
  const top = HEIGHT - height - 90;
  context.fillStyle = 'rgba(3, 8, 15, 0.82)';
  context.strokeStyle = 'rgba(255, 255, 255, 0.24)';
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(28, top, WIDTH - 56, height, 22);
  context.fill();
  context.stroke();
  context.textAlign = 'center';
  context.textBaseline = 'middle';

  lines.forEach((lineWords, lineIndex) => {
    const totalWidth = lineWords.reduce((total, word) => total + word.width, 0) + gap * (lineWords.length - 1);
    let x = (WIDTH - totalWidth) / 2;
    for (const word of lineWords) {
      const active = Number.isFinite(word.start) && storyTime >= word.start && storyTime < word.end;
      const textX = x + word.width / 2;
      const textY = top + 21 + lineHeight * (lineIndex + 0.5);
      context.lineWidth = 8;
      context.lineJoin = 'round';
      context.strokeStyle = 'rgba(0, 0, 0, 0.88)';
      context.strokeText(word.text, textX, textY);
      context.fillStyle = active ? '#FFE600' : '#FFFFFF';
      context.fillText(word.text, textX, textY);
      x += word.width + gap;
    }
  });
  context.restore();
}

function drawSceneArtwork(context, scene, colors, progress, localTime) {
  switch (scene.composition) {
    case 'mind_filter':
      drawMindFilter(context, colors, localTime);
      break;
    case 'evidence_scale':
      drawEvidenceScale(context, colors, localTime);
      break;
    case 'crowd_vs_one':
      drawCrowdVsOne(context, colors, progress, localTime);
      break;
    case 'hidden_truth_spotlight':
      drawHiddenTruth(context, colors, localTime);
      break;
    case 'stepping_stones':
      drawSteppingStones(context, colors, progress, localTime);
      break;
    case 'dual_paths':
      drawDualPaths(context, colors, progress, localTime);
      break;
    default:
      throw new Error(`Unsupported cinematic composition: ${scene.composition}`);
  }
}

function renderSceneCanvas(scene, localTime, duration, options = {}) {
  const sceneIndex = safeNumber(options.sceneIndex);
  const sceneSeed = String(options.sceneSeed || 'dimag-cinematic');
  const { canvas, context, colors, progress, motion, noise } = createSceneContext(
    scene,
    localTime,
    duration,
    sceneIndex,
    sceneSeed,
  );
  drawFarArchitecture(context, scene.composition, colors, localTime, motion, noise);
  context.save();
  applyParallaxTransform(context, motion, 1);
  drawSceneArtwork(context, scene, colors, progress, localTime);
  context.restore();
  drawForegroundPolish(context, colors, localTime, motion, noise, sceneIndex);

  if (options.transitionFrom && !options.disableTransition) {
    const transitionProgress = Easing.Cubic.InOut(clamp01(options.transitionProgress));
    const previousCanvas = renderSceneCanvas(
      options.transitionFrom.scene,
      options.transitionFrom.localTime,
      options.transitionFrom.duration,
      {
        sceneIndex: options.transitionFrom.sceneIndex,
        sceneSeed,
        disableTransition: true,
        skipOverlays: true,
      },
    );
    context.save();
    context.globalAlpha = 1 - transitionProgress;
    context.drawImage(previousCanvas, 0, 0);
    context.restore();
  }

  drawCinematicVignette(context);
  const storyTime = safeNumber(options.storyTime, localTime);
  if (!options.skipOverlays && options.hookText && storyTime < 2) drawHookBanner(context, options.hookText);
  const caption = options.captions?.find((cue) => storyTime >= cue.start && storyTime < cue.end);
  if (!options.skipOverlays && caption) drawCaption(context, caption, storyTime);
  return canvas;
}

export function renderVectorSceneFrame(
  scene,
  sceneIndex = 0,
  localTime = 0,
  duration = 6,
  quality = FRAME_QUALITY,
  overlays = {},
) {
  if (!scene || !CINEMATIC_COMPOSITIONS.includes(scene.composition)) {
    throw new Error('A supported cinematic composition is required to render a frame');
  }
  const colors = scene.backdrop?.colors;
  if (!Array.isArray(colors) || colors.length !== 3 || !colors.every(isHexColor)) {
    throw new Error('A valid three-color backdrop palette is required to render a frame');
  }
  const safeDuration = Math.max(0.001, safeNumber(duration, 6));
  const canvas = renderSceneCanvas(
    { ...scene, backdrop: { ...scene.backdrop, colors } },
    Math.max(0, safeNumber(localTime)),
    safeDuration,
    { ...overlays, sceneIndex, sceneSeed: overlays.sceneSeed },
  );
  return canvas.toBuffer(
    'image/jpeg',
    Math.max(10, Math.min(90, Math.round(safeNumber(quality, FRAME_QUALITY)))),
  );
}

export function splitCaptionBeats(subtitleBeats = []) {
  return groupSubtitleBeats(subtitleBeats);
}

export function createAssSubtitleContent(subtitleBeats = [], clipStart = 0, clipEnd = Number.POSITIVE_INFINITY, options = {}) {
  const width = Math.max(1, safeNumber(options.width, WIDTH));
  const height = Math.max(1, safeNumber(options.height, HEIGHT));
  const fontSize = Math.max(12, safeNumber(options.fontSize, 58));
  const marginV = Math.max(0, safeNumber(options.marginV, 250));
  const start = Math.max(0, safeNumber(clipStart));
  const end = Number.isFinite(Number(clipEnd)) ? Number(clipEnd) : Number.POSITIVE_INFINITY;
  const cues = splitCaptionBeats(subtitleBeats)
    .filter((cue) => cue.end > start && cue.start < end)
    .map((cue) => {
      const visibleWords = cue.words.filter((word) => word.end > start && word.start < end);
      return {
        start: Math.max(0, Math.max(cue.start, start) - start),
        end: Math.max(0, Math.min(cue.end, end) - start),
        text: visibleWords.map(({ text }) => text).join(' '),
      };
    })
    .filter((cue) => cue.text);
  const formatTime = (seconds) => {
    const centiseconds = Math.max(0, Math.round(seconds * 100));
    const hours = Math.floor(centiseconds / 360000);
    const minutes = Math.floor((centiseconds % 360000) / 6000);
    const remaining = centiseconds % 6000;
    const wholeSeconds = Math.floor(remaining / 100);
    const fraction = remaining % 100;
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(fraction).padStart(2, '0')}`;
  };
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Arial,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&HAA000000,-1,0,0,0,100,100,0,0,1,3,1,2,48,48,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events = cues.map((cue) => (
    `Dialogue: 0,${formatTime(cue.start)},${formatTime(cue.end)},Caption,,0,0,0,,${cue.text.replace(/[{}]/g, '\\$&')}`
  ));
  return `${header.concat(events).join('\n')}\n`;
}

function frameBoundaries(segments, durationSeconds) {
  const totalFrames = Math.ceil(durationSeconds * FPS);
  return segments.map((scene, index) => ({
    startFrame: Math.round(scene.start * FPS),
    endFrame: index === segments.length - 1
      ? totalFrames
      : Math.round(scene.end * FPS),
  }));
}

async function createVectorStoryFrames({
  segments,
  subtitleBeats,
  hookText,
  sceneSeed,
  tempDir,
  durationSeconds,
}) {
  if (!segments.length) return [];
  const captions = splitCaptionBeats(subtitleBeats);
  const boundaries = frameBoundaries(segments, durationSeconds);
  const totalFrames = boundaries.reduce((total, boundary) => total + boundary.endFrame - boundary.startFrame, 0);
  if (totalFrames > MAX_STORY_FRAMES) {
    throw new Error(`Cinematic render exceeds the ${MAX_STORY_FRAMES}-frame limit`);
  }
  await fs.mkdir(tempDir, { recursive: true });

  const renderedScenes = [];
  let totalBytes = 0;
  for (let sceneIndex = 0; sceneIndex < segments.length; sceneIndex += 1) {
    const scene = segments[sceneIndex];
    const boundary = boundaries[sceneIndex];
    const frameCount = boundary.endFrame - boundary.startFrame;
    if (frameCount <= 0) throw new Error(`Cinematic scene ${sceneIndex + 1} has no frames`);
    const mediaPath = path.join(tempDir, `vector-story-${sceneIndex}-%06d.jpg`);

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const globalFrame = boundary.startFrame + frameIndex;
      const storyTime = globalFrame / FPS;
      const localTime = Math.max(0, storyTime - scene.start);
      const previousScene = sceneIndex > 0 && localTime <= SCENE_TRANSITION_SECONDS
        ? segments[sceneIndex - 1]
        : null;
      const previousDuration = previousScene ? previousScene.end - previousScene.start : 0;
      const transitionFrom = previousScene
        ? {
            scene: previousScene,
            sceneIndex: sceneIndex - 1,
            duration: previousDuration,
            localTime: Math.max(0, previousDuration - SCENE_TRANSITION_SECONDS + localTime),
          }
        : null;
      const overlays = {
        storyTime,
        captions,
        hookText: normalizeHookText(hookText),
        sceneSeed,
        ...(transitionFrom ? {
          transitionFrom,
          transitionProgress: localTime / SCENE_TRANSITION_SECONDS,
        } : {}),
      };
      let frame = renderVectorSceneFrame(
        scene,
        sceneIndex,
        localTime,
        scene.end - scene.start,
        FRAME_QUALITY,
        overlays,
      );
      if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
        frame = renderVectorSceneFrame(
          scene,
          sceneIndex,
          localTime,
          scene.end - scene.start,
          16,
          overlays,
        );
      }
      if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
        throw new Error(`Cinematic story frames exceed the ${MAX_TEMP_FRAME_BYTES}-byte temporary-frame budget`);
      }
      const framePath = path.join(
        tempDir,
        `vector-story-${sceneIndex}-${String(frameIndex).padStart(6, '0')}.jpg`,
      );
      await fs.writeFile(framePath, frame);
      totalBytes += frame.length;
    }

    renderedScenes.push({
      ...scene,
      mediaPath,
      mediaType: 'frames',
      frameRate: FPS,
      frameCount,
      frameBytes: totalBytes,
      cameraMotion: false,
      overlaysBaked: true,
    });
  }

  console.info('[visuals] Cinematic story frames rendered', {
    sceneCount: renderedScenes.length,
    frameCount: totalFrames,
    frameBytes: totalBytes,
    durationSeconds,
  });
  return renderedScenes;
}

export async function createVectorSceneFrames(
  scenes,
  tempDir,
  durationSeconds,
  subtitleBeats = [],
  hookText = '',
  sceneSeed = '',
) {
  const duration = Math.max(0.001, safeNumber(durationSeconds, 0.001));
  const segments = Array.isArray(scenes) ? scenes : [];
  return createVectorStoryFrames({
    segments,
    subtitleBeats,
    hookText,
    sceneSeed,
    tempDir,
    durationSeconds: duration,
  });
}

export async function createCinematicVisuals({
  script,
  durationSeconds,
  visualMood,
  subtitleBeats = [],
  hookText = '',
  sceneSeed = '',
  tempDir,
  workDirectory,
  sceneCode,
  generateSceneCode,
}) {
  const startedAt = Date.now();
  const narrationSegments = createNarrationSegments(script, durationSeconds, subtitleBeats);
  if (!narrationSegments.length) throw new Error('A script and positive duration are required for cinematic visuals');

  const outputDirectory = tempDir || workDirectory;
  if (!outputDirectory) throw new Error('A temporary directory is required to render cinematic visuals');
  let scenePlan = normalizeSceneCode(sceneCode, script, durationSeconds, visualMood, subtitleBeats);
  if (!scenePlan && typeof generateSceneCode === 'function') {
    try {
      const candidate = await generateSceneCode({
        script,
        durationSeconds,
        visualMood,
        subtitleBeats,
        narrationSegments,
        sceneSeed,
      });
      scenePlan = normalizeSceneCode(candidate, script, durationSeconds, visualMood, subtitleBeats);
    } catch (error) {
      console.warn(
        `[visuals] Gemini cinematic scene generation failed; using story-aware fallback: ${error.message}`,
      );
    }
  }

  if (!scenePlan) {
    scenePlan = createFallbackPlan(script, durationSeconds, visualMood, subtitleBeats);
  }
  scenePlan = varySceneSequence(scenePlan, sceneSeed || script);

  const scenes = await createVectorStoryFrames({
    segments: scenePlan,
    subtitleBeats,
    hookText: normalizeHookText(hookText),
    sceneSeed: sceneSeed || script,
    tempDir: outputDirectory,
    durationSeconds,
  });
  return {
    scenes,
    captions: { cues: splitCaptionBeats(subtitleBeats) },
    generatedSceneCode: scenePlan,
    renderDurationMs: Date.now() - startedAt,
  };
}

export async function createCaptionOverlayFrames({
  backgroundPath,
  subtitleBeats = [],
  durationSeconds,
  hookText = '',
  tempDir,
}) {
  const image = await loadImage(backgroundPath);
  const captions = splitCaptionBeats(subtitleBeats);
  const totalFrames = Math.ceil(Math.max(0.001, safeNumber(durationSeconds, 0.001)) * FPS);
  if (totalFrames > MAX_STORY_FRAMES) {
    throw new Error(`Caption overlay exceeds the ${MAX_STORY_FRAMES}-frame limit`);
  }
  await fs.mkdir(tempDir, { recursive: true });
  let totalBytes = 0;
  const mediaPath = path.join(tempDir, 'caption-overlay-%06d.jpg');

  for (let frameIndex = 0; frameIndex < totalFrames; frameIndex += 1) {
    const storyTime = frameIndex / FPS;
    const canvas = createCanvas(WIDTH, HEIGHT);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, WIDTH, HEIGHT);
    if (hookText && storyTime < 2) drawHookBanner(context, normalizeHookText(hookText));
    const caption = captions.find((cue) => storyTime >= cue.start && storyTime < cue.end);
    if (caption) drawCaption(context, caption, storyTime);
    let frame = canvas.toBuffer('image/jpeg', FRAME_QUALITY);
    if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
      frame = canvas.toBuffer('image/jpeg', 12);
    }
    if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
      throw new Error(`Caption overlay frames exceed the ${MAX_TEMP_FRAME_BYTES}-byte temporary-frame budget`);
    }
    await fs.writeFile(
      path.join(tempDir, `caption-overlay-${String(frameIndex).padStart(6, '0')}.jpg`),
      frame,
    );
    totalBytes += frame.length;
  }

  return {
    mediaPath,
    mediaType: 'frames',
    frameRate: FPS,
    frameCount: totalFrames,
    frameBytes: totalBytes,
    overlaysBaked: true,
  };
}
