import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { Easing } from '@tweenjs/tween.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createNoise2D } from 'simplex-noise';
import { groupSubtitleBeats } from './subtitleTiming.js';

const WIDTH = 720;
const HEIGHT = 1280;
const OUTPUT_WIDTH = 540;
const OUTPUT_HEIGHT = 960;
const FPS = 8;
const MAX_TEMP_FRAME_BYTES = 2_800_000;
const MAX_STORY_FRAMES = 288;
const FRAME_QUALITY = 10;
const FRAME_FALLBACK_QUALITIES = [8, 6];
const SCENE_TRANSITION_SECONDS = 0.5;
const SCENE_TRANSITION_BACKDROP = '#071019';
const SCENE_EXECUTION_TIMEOUT_MS = 350;
const MAX_SCENE_CODE_LENGTH = 6000;
const SAFE_ZONE = Object.freeze({ x: 0, y: 250, width: WIDTH, height: 690 });
const noiseBySeed = new Map();
const sceneExecutors = new WeakMap();
const sceneScripts = new WeakMap();

export const CINEMATIC_FRAME_WIDTH = OUTPUT_WIDTH;
export const CINEMATIC_FRAME_HEIGHT = OUTPUT_HEIGHT;
export const CINEMATIC_FRAME_RATE = FPS;
export const CINEMATIC_MAX_FRAME_BYTES = MAX_TEMP_FRAME_BYTES;

const FORBIDDEN_SCENE_CODE = /\b(?:process|require|import|export|module|exports|fs|globalThis|global|eval|Function|constructor|__proto__|prototype|fetch|WebAssembly|Date|Promise|async|await|queueMicrotask|setTimeout|setInterval|Atomics|SharedArrayBuffer|Worker|document|window|XMLHttpRequest|navigator|new|__drawScene|__canvasContext|__canvasWidth|__canvasHeight|__sceneTime|__sceneProgress)\b/u;

const CANVAS_COLOR = /^(?:#[\da-f]{3,8}|rgba?\([\d.%\s,]+\)|hsla?\([\d.%\s,deg]+\)|[a-z]{1,20})$/iu;
const CANVAS_FONT = /^[\w\s,.'"-]{1,120}$/u;
const TEXT_ALIGNMENTS = new Set(['left', 'right', 'center', 'start', 'end']);
const TEXT_BASELINES = new Set(['top', 'hanging', 'middle', 'alphabetic', 'ideographic', 'bottom']);
const LINE_CAPS = new Set(['butt', 'round', 'square']);
const LINE_JOINS = new Set(['round', 'bevel', 'miter']);
const COMPOSITE_OPERATIONS = new Set(['source-over', 'lighter', 'multiply', 'screen', 'overlay']);

const safeNumber = (value, fallback = 0) => (
  Number.isFinite(Number(value)) ? Number(value) : fallback
);
const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
const clamp01 = (value) => clamp(value, 0, 1);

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
  if (Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 8) {
    return requestedCount;
  }
  if (durationSeconds >= 25) return 8;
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

  return Array.from({ length: sceneCount }, (_, index) => {
    const frameStart = Math.floor((totalFrames * index) / sceneCount);
    const frameEnd = Math.floor((totalFrames * (index + 1)) / sceneCount);
    const narrationSlice = narrationSlices[index].join(' ');
    const start = frameStart / FPS;
    const end = index === sceneCount - 1 ? duration : frameEnd / FPS;
    const subtitleSlice = beats.filter((beat) => {
      const midpoint = (Number(beat.start) + Number(beat.end)) / 2;
      return midpoint >= start && (midpoint < end || index === sceneCount - 1);
    }).map((beat) => ({
      start: Number(beat.start),
      end: Number(beat.end),
      text: beat.text.trim(),
    }));
    return { start, end, narrationSlice, narration: narrationSlice, subtitleBeats: subtitleSlice };
  });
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

function hueToHex(hue, saturation, lightness) {
  const chroma = (1 - Math.abs((2 * lightness) - 1)) * saturation;
  const segment = hue / 60;
  const secondary = chroma * (1 - Math.abs((segment % 2) - 1));
  const match = lightness - (chroma / 2);
  const [red, green, blue] = segment < 1
    ? [chroma, secondary, 0]
    : segment < 2
      ? [secondary, chroma, 0]
      : segment < 3
        ? [0, chroma, secondary]
        : segment < 4
          ? [0, secondary, chroma]
          : segment < 5
            ? [secondary, 0, chroma]
            : [chroma, 0, secondary];
  return `#${[red, green, blue].map((channel) => (
    Math.round((channel + match) * 255).toString(16).padStart(2, '0')
  )).join('')}`;
}

function createFallbackPalette(index, visualMood, narration, sceneSeed) {
  const mood = String(visualMood || '').toLowerCase();
  const moodOffset = mood.includes('warm') || mood.includes('gold') ? 18 : 0;
  const hue = (hashString(`${sceneSeed}:${index}:${narration}`) % 360 + moodOffset) % 360;
  return [
    hueToHex(hue, 0.44, 0.105),
    hueToHex((hue + 34) % 360, 0.46, 0.19),
    hueToHex((hue + 172) % 360, 0.84, 0.68),
  ];
}

export function createFallbackPlan(
  script,
  durationSeconds,
  visualMood,
  subtitleBeats = [],
  sceneSeed = '',
) {
  return createNarrationSegments(script, durationSeconds, subtitleBeats).map((segment, index) => ({
    ...segment,
    code: null,
    codeError: 'Gemini scene code unavailable',
    backdrop: {
      colors: createFallbackPalette(index, visualMood, segment.narration, sceneSeed || script),
    },
  }));
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[\da-f]{6}$/iu.test(value);
}

function isValidPalette(palette) {
  return Array.isArray(palette) && palette.length === 3 && palette.every(isHexColor);
}

function validateSceneCode(code) {
  if (typeof code !== 'string' || !code.trim() || code.length > MAX_SCENE_CODE_LENGTH) {
    return { script: null, reason: 'Scene code is empty or exceeds the size limit.' };
  }
  if (FORBIDDEN_SCENE_CODE.test(code)) {
    return { script: null, reason: 'Scene code uses a forbidden global or language feature.' };
  }
  try {
    return {
      script: new vm.Script(
        `(function(ctx, w, h, t, progress) { "use strict";\n${code}\n})`,
        { filename: 'gemini-canvas-scene.vm.js' },
      ),
      reason: '',
    };
  } catch {
    return { script: null, reason: 'Scene code is not valid JavaScript.' };
  }
}

export function normalizeSceneCode(
  candidate,
  script,
  durationSeconds,
  visualMood,
  subtitleBeats = [],
  sceneSeed = '',
) {
  const segments = createNarrationSegments(script, durationSeconds, subtitleBeats);
  if (
    !Array.isArray(candidate) ||
    candidate.length !== segments.length ||
    candidate.some((scene) => typeof scene?.code !== 'string') ||
    candidate.reduce((total, scene) => total + scene.code.length, 0) > 12000
  ) return null;

  const normalized = [];
  for (let index = 0; index < segments.length; index += 1) {
    const expected = segments[index];
    const generated = candidate[index];
    if (!generated || typeof generated !== 'object') return null;
    if (!Number.isFinite(Number(generated.start)) || !Number.isFinite(Number(generated.end))) return null;
    if (Math.abs(Number(generated.start) - expected.start) > 0.03) return null;
    if (Math.abs(Number(generated.end) - expected.end) > 0.03) return null;
    if (generated.narration !== expected.narration) return null;

    const result = validateSceneCode(generated.code);
    if (typeof generated.code === 'string' && !result.script) {
      console.warn(
        `[visuals] Scene ${index + 1} code was rejected; using narration fallback: ${result.reason}`,
      );
    }
    const scene = {
      ...expected,
      narration: expected.narration,
      spokenSegment: expected.narration,
      attentionHook: generated.attentionHook,
      visualAction: generated.visualAction,
      cameraMotion: generated.cameraMotion,
      palette: isValidPalette(generated.palette) ? [...generated.palette] : null,
      code: result.script ? generated.code : null,
      codeError: result.reason,
      backdrop: {
        colors: isValidPalette(generated.palette)
          ? [...generated.palette]
          : createFallbackPalette(index, visualMood, expected.narration, sceneSeed || script),
      },
    };
    if (result.script) sceneScripts.set(scene, result.script);
    normalized.push(scene);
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

function createCameraMotion(localTime, sceneIndex, noise) {
  const entrance = 1 - Easing.Cubic.InOut(clamp01(localTime / 0.45));
  return {
    x: noise(localTime * 0.19, sceneIndex + 0.4) * 9,
    y: noise(sceneIndex + 2.8, localTime * 0.17) * 7,
    zoom: 1 + Math.sin(localTime * 0.4 + sceneIndex) * 0.006 + entrance * 0.035,
  };
}

function applyParallaxTransform(context, motion, depth = 1) {
  const zoom = 1 + (motion.zoom - 1) * depth;
  context.translate(WIDTH / 2 + motion.x * depth, HEIGHT / 2 + motion.y * depth);
  context.scale(zoom, zoom);
  context.translate(-WIDTH / 2, -HEIGHT / 2);
}

function drawAtmosphere(context, colors, localTime, noise) {
  const sky = context.createLinearGradient(0, 0, WIDTH * 0.15, HEIGHT);
  sky.addColorStop(0, colors[0]);
  sky.addColorStop(0.56, colors[1]);
  sky.addColorStop(1, '#080D19');
  context.fillStyle = sky;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const glow = context.createRadialGradient(
    WIDTH * 0.52,
    HEIGHT * 0.49,
    8,
    WIDTH * 0.52,
    HEIGHT * 0.49,
    HEIGHT * 0.72,
  );
  glow.addColorStop(0, rgba(colors[2], 0.25));
  glow.addColorStop(1, rgba(colors[2], 0));
  context.fillStyle = glow;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  context.save();
  context.globalAlpha = 0.1;
  context.fillStyle = colors[2];
  for (let ray = 0; ray < 4; ray += 1) {
    const drift = noise(localTime * 0.06 + ray, 0.8) * 38;
    context.beginPath();
    context.moveTo(420 + ray * 64 + drift, 0);
    context.lineTo(460 + ray * 70 + drift, 0);
    context.lineTo(350 + ray * 22, HEIGHT);
    context.lineTo(310 + ray * 19, HEIGHT);
    context.closePath();
    context.fill();
  }
  context.restore();

  context.save();
  context.globalAlpha = 0.2;
  context.fillStyle = '#07121D';
  context.beginPath();
  context.moveTo(0, 760);
  context.bezierCurveTo(150, 560, 210, 840, 375, 690);
  context.bezierCurveTo(525, 550, 630, 760, WIDTH, 625);
  context.lineTo(WIDTH, HEIGHT);
  context.lineTo(0, HEIGHT);
  context.closePath();
  context.fill();
  context.restore();
}

function drawForegroundPolish(context, colors, localTime, noise, sceneIndex) {
  context.save();
  context.globalAlpha = 0.54;
  for (let index = 0; index < 8; index += 1) {
    const x = (index * 137 + noise(localTime * 0.04 + index, sceneIndex + 1) * 72 + WIDTH) % WIDTH;
    const y = (index * 173 - localTime * (5 + index % 4) + HEIGHT * 2) % HEIGHT;
    const radius = 4 + (index % 3) * 2;
    const glow = context.createRadialGradient(x, y, 0, x, y, radius * 4);
    glow.addColorStop(0, rgba(colors[2], 0.4));
    glow.addColorStop(1, rgba(colors[2], 0));
    context.fillStyle = glow;
    context.fillRect(x - radius * 4, y - radius * 4, radius * 8, radius * 8);
  }
  context.restore();
}

function drawCinematicVignette(context) {
  const vignette = context.createRadialGradient(
    WIDTH / 2,
    HEIGHT / 2,
    HEIGHT * 0.24,
    WIDTH / 2,
    HEIGHT / 2,
    HEIGHT * 0.74,
  );
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
  vignette.addColorStop(1, 'rgba(0, 0, 0, 0.48)');
  context.fillStyle = vignette;
  context.fillRect(0, 0, WIDTH, HEIGHT);
}

function safeHostFunction(callback) {
  const wrapped = (...args) => {
    try {
      return callback(...args);
    } catch (error) {
      const message = error && typeof error.message === 'string'
        ? error.message.slice(0, 160)
        : 'invalid canvas operation';
      throw `Canvas operation failed: ${message}`;
    }
  };
  Object.setPrototypeOf(wrapped, null);
  return Object.freeze(wrapped);
}

function canvasNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Canvas coordinates must be finite numbers.');
  }
  return clamp(value, -10000, 10000);
}

function canvasText(value, maximumLength = 256) {
  if (typeof value !== 'string' || value.length > maximumLength) {
    throw new TypeError('Canvas text must be a short string.');
  }
  return value;
}

function createSafeCanvasFacade(context) {
  const facade = Object.create(null);
  const gradientRefs = new WeakMap();
  let savedStates = 0;

  function createGradient(method, args) {
    const gradient = context[method](...args.map(canvasNumber));
    const wrapper = Object.create(null);
    Object.defineProperty(wrapper, 'addColorStop', {
      value: safeHostFunction((offset, color) => {
        const safeOffset = canvasNumber(offset);
        const safeColor = canvasText(color, 40);
        if (safeOffset < 0 || safeOffset > 1 || !CANVAS_COLOR.test(safeColor)) {
          throw new TypeError('Invalid gradient stop.');
        }
        gradient.addColorStop(safeOffset, safeColor);
      }),
      enumerable: true,
    });
    Object.freeze(wrapper);
    gradientRefs.set(wrapper, gradient);
    return wrapper;
  }

  const propertyRules = {
    fillStyle: (value) => {
      if (typeof value === 'string' && CANVAS_COLOR.test(value)) context.fillStyle = value;
      else if (value && typeof value === 'object' && gradientRefs.has(value)) {
        context.fillStyle = gradientRefs.get(value);
      }
    },
    strokeStyle: (value) => {
      if (typeof value === 'string' && CANVAS_COLOR.test(value)) context.strokeStyle = value;
      else if (value && typeof value === 'object' && gradientRefs.has(value)) {
        context.strokeStyle = gradientRefs.get(value);
      }
    },
    font: (value) => {
      if (typeof value === 'string' && CANVAS_FONT.test(value)) context.font = value;
    },
    textAlign: (value) => {
      if (TEXT_ALIGNMENTS.has(value)) context.textAlign = value;
    },
    textBaseline: (value) => {
      if (TEXT_BASELINES.has(value)) context.textBaseline = value;
    },
    lineCap: (value) => {
      if (LINE_CAPS.has(value)) context.lineCap = value;
    },
    lineJoin: (value) => {
      if (LINE_JOINS.has(value)) context.lineJoin = value;
    },
    globalCompositeOperation: (value) => {
      if (COMPOSITE_OPERATIONS.has(value)) context.globalCompositeOperation = value;
    },
    globalAlpha: (value) => {
      if (typeof value === 'number' && Number.isFinite(value)) context.globalAlpha = clamp(value, 0, 1);
    },
    lineWidth: (value) => {
      if (typeof value === 'number' && Number.isFinite(value)) context.lineWidth = clamp(value, 0.1, 100);
    },
    shadowBlur: (value) => {
      if (typeof value === 'number' && Number.isFinite(value)) context.shadowBlur = clamp(value, 0, 80);
    },
    shadowColor: (value) => {
      if (typeof value === 'string' && CANVAS_COLOR.test(value)) context.shadowColor = value;
    },
  };

  for (const [property, assign] of Object.entries(propertyRules)) {
    Object.defineProperty(facade, property, {
      enumerable: true,
      get: safeHostFunction(() => {
        const value = context[property];
        if (property.endsWith('Style') && typeof value !== 'string') return undefined;
        return value;
      }),
      set: safeHostFunction(assign),
    });
  }

  const noArgumentMethods = ['beginPath', 'closePath', 'fill', 'stroke', 'clip'];
  for (const method of noArgumentMethods) {
    Object.defineProperty(facade, method, {
      value: safeHostFunction((rule) => {
        if ((method === 'fill' || method === 'clip') && rule === 'evenodd') context[method](rule);
        else context[method]();
      }),
      enumerable: true,
    });
  }

  const numericMethods = {
    moveTo: 2,
    lineTo: 2,
    bezierCurveTo: 6,
    quadraticCurveTo: 4,
    rect: 4,
    roundRect: 4,
    fillRect: 4,
    strokeRect: 4,
    clearRect: 4,
    translate: 2,
    rotate: 1,
  };
  for (const [method, count] of Object.entries(numericMethods)) {
    Object.defineProperty(facade, method, {
      value: safeHostFunction((...args) => {
        if (args.length < count) throw new TypeError(`Canvas ${method} needs ${count} numbers.`);
        const values = args.slice(0, method === 'roundRect' ? 5 : count).map(canvasNumber);
        context[method](...values);
      }),
      enumerable: true,
    });
  }

  Object.defineProperty(facade, 'scale', {
    value: safeHostFunction((x, y) => (
      context.scale(clamp(canvasNumber(x), -8, 8), clamp(canvasNumber(y), -8, 8))
    )),
    enumerable: true,
  });
  Object.defineProperty(facade, 'arc', {
    value: safeHostFunction((...args) => {
      const values = args.slice(0, 5).map(canvasNumber);
      if (values.length !== 5) throw new TypeError('Canvas arc needs five numbers.');
      context.arc(...values, args[5] === true);
    }),
    enumerable: true,
  });
  Object.defineProperty(facade, 'ellipse', {
    value: safeHostFunction((...args) => {
      const values = args.slice(0, 7).map(canvasNumber);
      if (values.length !== 7) throw new TypeError('Canvas ellipse needs seven numbers.');
      context.ellipse(...values, args[7] === true);
    }),
    enumerable: true,
  });
  for (const method of ['fillText', 'strokeText']) {
    Object.defineProperty(facade, method, {
      value: safeHostFunction((text, x, y, maxWidth) => {
        const safeText = canvasText(text);
        const values = [canvasNumber(x), canvasNumber(y)];
        if (typeof maxWidth === 'number' && Number.isFinite(maxWidth)) {
          values.push(clamp(maxWidth, 0, 1000));
        }
        context[method](safeText, ...values);
      }),
      enumerable: true,
    });
  }
  for (const [method, count] of [['createLinearGradient', 4], ['createRadialGradient', 6]]) {
    Object.defineProperty(facade, method, {
      value: safeHostFunction((...args) => {
        if (args.length < count) throw new TypeError(`Canvas ${method} needs ${count} numbers.`);
        return createGradient(method, args.slice(0, count));
      }),
      enumerable: true,
    });
  }

  Object.defineProperty(facade, 'save', {
    value: safeHostFunction(() => {
      if (savedStates >= 32) throw new RangeError('Canvas save nesting limit exceeded.');
      context.save();
      savedStates += 1;
    }),
    enumerable: true,
  });
  Object.defineProperty(facade, 'restore', {
    value: safeHostFunction(() => {
      if (savedStates > 0) {
        context.restore();
        savedStates -= 1;
      }
    }),
    enumerable: true,
  });

  Object.freeze(facade);
  return {
    facade,
    restoreAll() {
      while (savedStates > 0) {
        context.restore();
        savedStates -= 1;
      }
    },
  };
}

function createSceneExecutor(scene) {
  const sandbox = Object.create(null);
  for (const blockedGlobal of [
    'process', 'require', 'import', 'fs', 'module', 'exports', 'global', 'globalThis',
    'Function', 'eval', 'WebAssembly', 'Promise', 'Date', 'fetch', 'console', 'setTimeout',
    'setInterval', 'queueMicrotask', 'Buffer', 'URL', 'URLSearchParams', 'Worker',
  ]) {
    sandbox[blockedGlobal] = undefined;
  }
  const context = vm.createContext(sandbox, {
    name: 'gemini-canvas-scene',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });
  const sceneScript = sceneScripts.get(scene) || validateSceneCode(scene.code).script;
  if (!sceneScript) throw new Error('Scene code could not be compiled.');
  const drawFunction = sceneScript.runInContext(context, {
    timeout: SCENE_EXECUTION_TIMEOUT_MS,
  });
  sandbox.__drawScene = drawFunction;
  return {
    sandbox,
    context,
    invokeScript: new vm.Script(
      '__drawScene(__canvasContext, __canvasWidth, __canvasHeight, __sceneTime, __sceneProgress)',
      { filename: 'gemini-canvas-frame.vm.js' },
    ),
    failed: false,
  };
}

function executeSceneCode(scene, context, localTime, progress) {
  let executor;
  let facade;
  try {
    executor = sceneExecutors.get(scene);
    if (!executor) {
      executor = createSceneExecutor(scene);
      sceneExecutors.set(scene, executor);
    }
    if (executor.failed) return false;

    facade = createSafeCanvasFacade(context);
    executor.sandbox.rig = createRigFacade(facade.facade);
    executor.sandbox.__canvasContext = facade.facade;
    executor.sandbox.__canvasWidth = WIDTH;
    executor.sandbox.__canvasHeight = HEIGHT;
    executor.sandbox.__sceneTime = localTime;
    executor.sandbox.__sceneProgress = progress;
    executor.invokeScript.runInContext(executor.context, {
      timeout: SCENE_EXECUTION_TIMEOUT_MS,
    });
    return true;
  } catch (error) {
    if (executor) {
      executor.failed = true;
    } else {
      executor = { failed: true };
      sceneExecutors.set(scene, executor);
    }
    const message = error && typeof error.message === 'string'
      ? error.message.slice(0, 180)
      : 'scene code failed';
    console.warn(`[visuals] Generated scene code failed; using narration fallback: ${message}`);
    return false;
  } finally {
    facade?.restoreAll();
  }
}

const CARTOON_EMOTIONS = new Set(['neutral', 'tense', 'thinking', 'realization', 'confident']);
const CARTOON_ACTIONS = new Set(['idle', 'pointing', 'thinking_chin', 'shielding', 'celebrating', 'reaching']);
const ENVIRONMENT_KINDS = new Set(['studio_spotlight', 'city_night', 'mind_room', 'crossroads', 'clock_tower']);
const PROP_KINDS = new Set([
  'glowing_phone', 'thought_cloud', 'golden_scale', 'locked_door_key',
  'chess_crown', 'hourglass', 'spotlight_mirror',
]);
const RIG_OPTION_KEYS = new Set([
  'kind', 'x', 'y', 'groundY', 'scale', 'facing', 'gazeX', 'gazeY',
  'emotion', 'action', 'skin', 'hair', 'jacket', 'accent', 'secondary',
  'time', 'progress', 'focusX', 'focusY', 'radius',
]);

function readRigOptions(options) {
  const result = Object.create(null);
  if (!options || typeof options !== 'object') return result;
  for (const key of RIG_OPTION_KEYS) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(options, key);
    } catch {
      continue;
    }
    if (!descriptor || !('value' in descriptor)) continue;
    const value = descriptor.value;
    if (
      typeof value === 'string' && value.length <= 32 ||
      typeof value === 'number' && Number.isFinite(value) ||
      typeof value === 'boolean'
    ) result[key] = value;
  }
  return result;
}

function rigColor(value, fallback) {
  return typeof value === 'string' && /^#[\da-f]{6}$/iu.test(value) ? value : fallback;
}

function rigGlow(ctx, x, y, radius, color, alpha = 0.3) {
  const glow = ctx.createRadialGradient(x, y, 2, x, y, radius);
  glow.addColorStop(0, rgba(color, alpha));
  glow.addColorStop(1, 'rgba(7, 16, 25, 0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

export function drawStoryAtmosphere(ctx, options = {}) {
  const opts = readRigOptions(options);
  const kind = ['light_rays', 'particles', 'focus_rings'].includes(opts.kind)
    ? opts.kind
    : 'particles';
  const x = clamp(safeNumber(opts.x, WIDTH / 2), SAFE_ZONE.x, SAFE_ZONE.x + SAFE_ZONE.width);
  const y = clamp(safeNumber(opts.y, SAFE_ZONE.y + SAFE_ZONE.height / 2), SAFE_ZONE.y, SAFE_ZONE.y + SAFE_ZONE.height);
  const radius = clamp(safeNumber(opts.radius, 280), 80, 460);
  const accent = rigColor(opts.accent, '#F2C66D');
  const secondary = rigColor(opts.secondary, '#79C5EE');
  const time = safeNumber(opts.time);

  ctx.save();
  if (kind === 'light_rays') {
    for (let ray = 0; ray < 9; ray += 1) {
      const angle = -Math.PI * 0.88 + ray * Math.PI * 0.22 + Math.sin(time * 0.35 + ray) * 0.035;
      const spread = 0.09 + Math.sin(time * 0.8 + ray) * 0.025;
      ctx.globalAlpha = 0.1 + (ray % 3) * 0.025;
      ctx.fillStyle = ray % 2 ? secondary : accent;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(angle - spread) * radius, y + Math.sin(angle - spread) * radius);
      ctx.lineTo(x + Math.cos(angle + spread) * radius, y + Math.sin(angle + spread) * radius);
      ctx.closePath();
      ctx.fill();
    }
  } else if (kind === 'focus_rings') {
    for (let ring = 0; ring < 4; ring += 1) {
      const ringRadius = radius * (0.34 + ring * 0.19) + Math.sin(time * 1.8 + ring) * 6;
      ctx.globalAlpha = 0.48 - ring * 0.09;
      ctx.strokeStyle = ring % 2 ? secondary : accent;
      ctx.lineWidth = 3 + (3 - ring);
      ctx.beginPath();
      ctx.ellipse(x, y, ringRadius, ringRadius * 0.72, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else {
    for (let particle = 0; particle < 24; particle += 1) {
      const offsetX = (particle * 73 + Math.sin(time * 1.3 + particle) * 34 + WIDTH * 2) % WIDTH;
      const offsetY = (particle * 97 + Math.cos(time * 1.1 + particle) * 26 + SAFE_ZONE.height * 2) % SAFE_ZONE.height;
      const particleX = SAFE_ZONE.x + offsetX;
      const particleY = SAFE_ZONE.y + offsetY;
      ctx.globalAlpha = 0.28 + (Math.sin(time * 2 + particle) + 1) * 0.2;
      ctx.fillStyle = particle % 3 ? accent : secondary;
      ctx.beginPath();
      ctx.arc(particleX, particleY, 1.5 + (particle % 3), 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

export function drawCartoonCharacter(ctx, options = {}) {
  const opts = readRigOptions(options);
  const scale = clamp(safeNumber(opts.scale, 1), 0.45, 1.75);
  const facing = opts.facing === -1 ? -1 : 1;
  const minX = SAFE_ZONE.x + (facing === 1 ? 75 : 140) * scale;
  const maxX = SAFE_ZONE.x + SAFE_ZONE.width - (facing === 1 ? 140 : 75) * scale;
  const x = clamp(safeNumber(opts.x, 330), minX, maxX);
  const groundY = clamp(safeNumber(opts.groundY, safeNumber(opts.y, 850)), SAFE_ZONE.y + 275 * scale, SAFE_ZONE.y + SAFE_ZONE.height);
  const emotion = CARTOON_EMOTIONS.has(opts.emotion) ? opts.emotion : 'curious';
  const action = CARTOON_ACTIONS.has(opts.action) ? opts.action : 'idle';
  const skin = rigColor(opts.skin, '#E7B58E');
  const hair = rigColor(opts.hair, '#182331');
  const jacket = rigColor(opts.jacket, '#31536A');
  const accent = rigColor(opts.accent, '#F2C66D');
  const time = safeNumber(opts.time);
  const gazeX = clamp(safeNumber(opts.gazeX, facing * 3), -7, 7);
  const gazeY = clamp(safeNumber(opts.gazeY, 1), -5, 5);
  const bob = Math.sin(time * 2.2) * 2.5;

  ctx.save();
  ctx.translate(x, groundY + bob);
  ctx.scale(scale * facing, scale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = rgba(accent, 0.35);
  ctx.shadowBlur = 12;

  ctx.fillStyle = 'rgba(1, 7, 13, 0.46)';
  ctx.beginPath();
  ctx.ellipse(0, -4, 76, 15, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.fillStyle = jacket;
  ctx.strokeStyle = '#101B27';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(-48, -154, 96, 142, 25);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = rgba(accent, 0.78);
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(0, -143);
  ctx.lineTo(0, -28);
  ctx.moveTo(-25, -93);
  ctx.lineTo(-8, -79);
  ctx.moveTo(25, -93);
  ctx.lineTo(8, -79);
  ctx.stroke();
  ctx.fillStyle = '#172433';
  ctx.beginPath();
  ctx.roundRect(-39, -18, 30, 18, 8);
  ctx.roundRect(9, -18, 30, 18, 8);
  ctx.fill();

  ctx.strokeStyle = '#172433';
  ctx.lineWidth = 14;
  ctx.beginPath();
  ctx.moveTo(-24, -23);
  ctx.lineTo(-31, -3);
  ctx.moveTo(24, -23);
  ctx.lineTo(31, -3);
  ctx.stroke();

  const leftArm = action === 'thinking_chin'
    ? [-49, -126, -75, -100, -29, -82, -11, -93]
    : action === 'shielding'
      ? [-49, -126, -81, -118, -72, -79, -40, -69]
      : action === 'celebrating'
        ? [-49, -126, -77, -163, -88, -210, -75, -216]
        : [-49, -126, -77, -108, -71, -70, -53, -64];
  const rightArm = action === 'pointing' || action === 'reaching'
    ? [49, -126, 78, -146, 104, -168, 125, -164]
    : action === 'celebrating'
      ? [49, -126, 77, -163, 88, -210, 75, -216]
      : [49, -126, 78, -108, 72, -70, 54, -64];
  ctx.strokeStyle = jacket;
  ctx.lineWidth = 20;
  ctx.beginPath();
  ctx.moveTo(leftArm[0], leftArm[1]);
  ctx.quadraticCurveTo(leftArm[2], leftArm[3], leftArm[4], leftArm[5]);
  ctx.lineTo(leftArm[6], leftArm[7]);
  ctx.moveTo(rightArm[0], rightArm[1]);
  ctx.quadraticCurveTo(rightArm[2], rightArm[3], rightArm[4], rightArm[5]);
  ctx.lineTo(rightArm[6], rightArm[7]);
  ctx.stroke();

  for (const [handX, handY] of [[leftArm[6], leftArm[7]], [rightArm[6], rightArm[7]]]) {
    ctx.fillStyle = skin;
    ctx.beginPath();
    ctx.arc(handX, handY, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#7F5145';
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  if (action === 'pointing' || action === 'reaching') {
    ctx.strokeStyle = skin;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(125, -164);
    ctx.lineTo(140, -169);
    ctx.stroke();
  }

  ctx.fillStyle = skin;
  ctx.strokeStyle = '#7F5145';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.ellipse(0, -190, 53, 62, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(-53, -186, 10, 15, 0, 0, Math.PI * 2);
  ctx.ellipse(53, -186, 10, 15, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = hair;
  ctx.beginPath();
  ctx.moveTo(-52, -205);
  ctx.quadraticCurveTo(-59, -267, -7, -258);
  ctx.quadraticCurveTo(31, -272, 54, -226);
  ctx.lineTo(48, -207);
  ctx.quadraticCurveTo(17, -231, -1, -220);
  ctx.quadraticCurveTo(-25, -205, -52, -205);
  ctx.fill();
  ctx.strokeStyle = rgba(accent, 0.72);
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(-35, -245);
  ctx.quadraticCurveTo(2, -270, 37, -237);
  ctx.stroke();

  const browLift = emotion === 'realization' ? -9 : emotion === 'thinking' ? -5 : 0;
  const browPinch = emotion === 'tense' ? 8 : 0;
  ctx.strokeStyle = hair;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(-34, -211 + browLift);
  ctx.quadraticCurveTo(-21, -218 + browLift + browPinch, -9, -211);
  ctx.moveTo(9, -211);
  ctx.quadraticCurveTo(22, -218 + browLift + browPinch, 34, -211 + browLift);
  ctx.stroke();

  ctx.fillStyle = '#FFF3D9';
  ctx.beginPath();
  ctx.ellipse(-21, -194, 11, 14, 0, 0, Math.PI * 2);
  ctx.ellipse(21, -194, 11, 14, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#172331';
  ctx.beginPath();
  ctx.arc(-21 + gazeX, -194 + gazeY, 6, 0, Math.PI * 2);
  ctx.arc(21 + gazeX, -194 + gazeY, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(-23 + gazeX, -197 + gazeY, 2, 0, Math.PI * 2);
  ctx.arc(19 + gazeX, -197 + gazeY, 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = '#A96559';
  ctx.lineWidth = 4;
  ctx.beginPath();
  if (emotion === 'realization') {
    ctx.ellipse(0, -164, 8, 12, 0, 0, Math.PI * 2);
  } else if (emotion === 'tense') {
    ctx.moveTo(-12, -164);
    ctx.quadraticCurveTo(0, -174, 12, -164);
  } else {
    ctx.moveTo(-13, -168);
    ctx.quadraticCurveTo(0, emotion === 'confident' ? -155 : -159, 13, -168);
  }
  ctx.stroke();
  ctx.restore();
}

export function drawStoryEnvironment(ctx, options = {}) {
  const opts = readRigOptions(options);
  const kind = ENVIRONMENT_KINDS.has(opts.kind) ? opts.kind : 'studio_spotlight';
  const accent = rigColor(opts.accent, '#D89E61');
  const secondary = rigColor(opts.secondary, '#5CA6C4');
  const time = safeNumber(opts.time);
  ctx.save();

  const haloX = kind === 'crossroads' ? 360 : 430;
  const haloY = kind === 'clock_tower' ? 480 : 570;
  rigGlow(ctx, haloX, haloY, kind === 'studio_spotlight' ? 340 : 260, accent, 0.22);
  rigGlow(ctx, 210, 540, 240, secondary, 0.09);

  ctx.globalAlpha = 0.42;
  ctx.fillStyle = '#102132';
  const skylineHeights = kind === 'city_night' || kind === 'clock_tower'
    ? [120, 185, 145, 235, 155, 205, 132]
    : [70, 112, 82, 138, 76, 110, 66];
  for (let index = 0; index < skylineHeights.length; index += 1) {
    const x = 60 + index * 86;
    const height = skylineHeights[index];
    ctx.beginPath();
    ctx.roundRect(x, 790 - height, 64, height, 12);
    ctx.fill();
    ctx.fillStyle = rgba(index % 2 ? secondary : accent, 0.54);
    for (let row = 0; row < Math.floor(height / 38); row += 1) {
      ctx.beginPath();
      ctx.roundRect(x + 10, 806 - height + row * 28, 8, 11, 3);
      ctx.roundRect(x + 34, 806 - height + row * 28, 8, 11, 3);
      ctx.fill();
    }
    ctx.fillStyle = '#102132';
  }
  ctx.globalAlpha = 1;

  ctx.strokeStyle = rgba(accent, 0.28);
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(60, 820);
  ctx.quadraticCurveTo(360, 800 + Math.sin(time * 0.5) * 5, 660, 820);
  ctx.stroke();
  for (let line = 0; line < 5; line += 1) {
    ctx.globalAlpha = 0.22 - line * 0.025;
    ctx.strokeStyle = line % 2 ? secondary : accent;
    ctx.beginPath();
    ctx.moveTo(360, 805);
    ctx.lineTo(60 + line * 20, 937);
    ctx.moveTo(360, 805);
    ctx.lineTo(660 - line * 20, 937);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  if (kind === 'crossroads') {
    ctx.strokeStyle = rgba(accent, 0.72);
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(360, 820);
    ctx.bezierCurveTo(355, 720, 245, 705, 176, 610);
    ctx.moveTo(360, 820);
    ctx.bezierCurveTo(365, 720, 475, 705, 544, 610);
    ctx.stroke();
    rigGlow(ctx, 176, 610, 78, secondary, 0.2);
    rigGlow(ctx, 544, 610, 78, accent, 0.2);
  } else if (kind === 'clock_tower') {
    ctx.strokeStyle = rgba(secondary, 0.55);
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.roundRect(295, 340, 130, 450, 56);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(360, 440, 46, 0, Math.PI * 2);
    ctx.moveTo(360, 440);
    ctx.lineTo(360 + Math.cos(time * 0.7) * 28, 440 + Math.sin(time * 0.7) * 28);
    ctx.moveTo(360, 440);
    ctx.lineTo(360 + Math.cos(time * 0.2 - 1) * 20, 440 + Math.sin(time * 0.2 - 1) * 20);
    ctx.stroke();
  } else if (kind === 'mind_room') {
    ctx.strokeStyle = rgba(secondary, 0.34);
    ctx.lineWidth = 5;
    for (let ring = 0; ring < 3; ring += 1) {
      ctx.beginPath();
      ctx.ellipse(360, 600, 125 + ring * 48, 80 + ring * 30, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (kind === 'studio_spotlight') {
    ctx.globalAlpha = 0.13;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(360, 255);
    ctx.lineTo(110, 825);
    ctx.lineTo(610, 825);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
    rigGlow(ctx, 360, 830, 145, accent, 0.2);
  }
  ctx.restore();
}

export function drawStoryProp(ctx, options = {}) {
  const opts = readRigOptions(options);
  const kind = PROP_KINDS.has(opts.kind) ? opts.kind : 'glowing_phone';
  const x = clamp(safeNumber(opts.x, 470), 200, 520);
  const y = clamp(safeNumber(opts.y, 620), 390, 800);
  const scale = clamp(safeNumber(opts.scale, 0.55), 0.28, 0.9);
  const accent = rigColor(opts.accent, '#F2C66D');
  const time = safeNumber(opts.time);
  ctx.save();
  ctx.translate(x, y + Math.sin(time * 2) * 3);
  ctx.scale(scale, scale);
  rigGlow(ctx, 0, 0, 180, accent, 0.18);
  ctx.lineWidth = 8;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = accent;
  ctx.shadowBlur = 15;
  ctx.strokeStyle = '#101C28';

  if (kind === 'glowing_phone') {
    ctx.fillStyle = '#172838';
    ctx.beginPath();
    ctx.roundRect(-76, -132, 152, 264, 28);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#0A1723';
    ctx.beginPath();
    ctx.roundRect(-62, -112, 124, 224, 18);
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 5;
    for (let index = 0; index < 3; index += 1) {
      const ny = -67 + index * 54;
      ctx.fillStyle = rgba(accent, 0.65 - index * 0.1);
      ctx.beginPath();
      ctx.roundRect(-46, ny, 92, 34, 12);
      ctx.fill();
      ctx.fillStyle = '#FFF2CF';
      ctx.beginPath();
      ctx.arc(-30, ny + 17, 7, 0, Math.PI * 2);
      ctx.fill();
    }
    rigGlow(ctx, 0, -112, 80, accent, 0.25);
  } else if (kind === 'thought_cloud') {
    ctx.fillStyle = '#D8E9EE';
    ctx.strokeStyle = '#456A7D';
    ctx.beginPath();
    ctx.arc(-48, -8, 48, 0, Math.PI * 2);
    ctx.arc(0, -42, 62, 0, Math.PI * 2);
    ctx.arc(53, -5, 47, 0, Math.PI * 2);
    ctx.roundRect(-82, -16, 164, 60, 25);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(-20, -8, 7, 0, Math.PI * 2);
    ctx.arc(0, -8, 7, 0, Math.PI * 2);
    ctx.arc(20, -8, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(-43, 62, 10, 0, Math.PI * 2);
    ctx.arc(-59, 88, 6, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === 'golden_scale') {
    ctx.strokeStyle = '#B88A42';
    ctx.fillStyle = '#E6BC65';
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(0, -112);
    ctx.lineTo(0, 98);
    ctx.moveTo(-103, 99);
    ctx.lineTo(103, 99);
    ctx.moveTo(-112, -71);
    ctx.lineTo(112, -71);
    ctx.stroke();
    for (const side of [-1, 1]) {
      const tilt = Math.sin(time * 1.3) * side * 7;
      ctx.beginPath();
      ctx.moveTo(side * 96, -71 - tilt);
      ctx.lineTo(side * 130, 28 - tilt);
      ctx.moveTo(side * 96, -71 - tilt);
      ctx.lineTo(side * 62, 28 - tilt);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(side * 96, 34 - tilt, 47, 14, 0, 0, Math.PI);
      ctx.fill();
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(0, -111, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (kind === 'locked_door_key') {
    ctx.fillStyle = '#26394A';
    ctx.beginPath();
    ctx.roundRect(-84, -118, 168, 236, 70);
    ctx.fill();
    ctx.strokeStyle = '#72899A';
    ctx.stroke();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 13;
    ctx.beginPath();
    ctx.arc(34, 5, 23, 0, Math.PI * 2);
    ctx.moveTo(57, 5);
    ctx.lineTo(126, 5);
    ctx.lineTo(126, 24);
    ctx.moveTo(93, 5);
    ctx.lineTo(93, 22);
    ctx.stroke();
    rigGlow(ctx, 40, 4, 82, accent, 0.3);
  } else if (kind === 'chess_crown') {
    ctx.fillStyle = '#EBCB79';
    ctx.strokeStyle = '#8E682F';
    ctx.beginPath();
    ctx.moveTo(-91, 69);
    ctx.lineTo(-72, -48);
    ctx.lineTo(-25, -5);
    ctx.lineTo(0, -103);
    ctx.lineTo(28, -5);
    ctx.lineTo(74, -48);
    ctx.lineTo(92, 69);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.roundRect(-99, 69, 198, 29, 8);
    ctx.fill();
    ctx.stroke();
    for (const dotX of [-72, 0, 74]) {
      ctx.beginPath();
      ctx.arc(dotX, dotX === 0 ? -103 : -48, 11, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === 'hourglass') {
    ctx.strokeStyle = '#DDBB72';
    ctx.fillStyle = rgba(accent, 0.7);
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(-65, -112);
    ctx.lineTo(65, -112);
    ctx.moveTo(-65, 112);
    ctx.lineTo(65, 112);
    ctx.moveTo(-52, -106);
    ctx.bezierCurveTo(-55, -34, 55, -26, 52, 106);
    ctx.moveTo(52, -106);
    ctx.bezierCurveTo(55, -34, -55, -26, -52, 106);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-37, 46);
    ctx.lineTo(37, 46);
    ctx.lineTo(0, 95);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 4 + Math.sin(time * 2) * 4, 9, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.fillStyle = '#274054';
    ctx.beginPath();
    ctx.ellipse(0, 0, 76, 105, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 9;
    ctx.stroke();
    ctx.fillStyle = '#152637';
    ctx.beginPath();
    ctx.ellipse(0, 0, 42, 68, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#E8C882';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.ellipse(0, 0, 26, 48, 0, 0, Math.PI * 2);
    ctx.stroke();
    rigGlow(ctx, 0, 0, 105, accent, 0.22);
  }
  ctx.restore();
}

function createRigFacade(canvasFacade) {
  const rig = Object.create(null);
  const helpers = {
    drawCartoonCharacter,
    drawStoryEnvironment,
    drawStoryProp,
    drawStoryAtmosphere,
  };
  for (const [name, draw] of Object.entries(helpers)) {
    Object.defineProperty(rig, name, {
      enumerable: true,
      value: safeHostFunction((ctx, options) => {
        if (ctx !== canvasFacade) throw new TypeError('Cartoon rig requires the restricted canvas context.');
        return draw(ctx, readRigOptions(options));
      }),
    });
  }
  return Object.freeze(rig);
}

function drawPhoneProp(context, color, time) {
  const pulse = 1 + Math.sin(time * 4) * 0.035;
  context.save();
  context.translate(WIDTH / 2, 570);
  context.scale(pulse, pulse);
  context.shadowColor = color;
  context.shadowBlur = 35;
  context.fillStyle = '#101B2A';
  context.beginPath();
  context.roundRect(-115, -205, 230, 410, 28);
  context.fill();
  context.shadowBlur = 0;
  const screen = context.createLinearGradient(-90, -165, 90, 165);
  screen.addColorStop(0, '#17364A');
  screen.addColorStop(1, '#0B1825');
  context.fillStyle = screen;
  context.beginPath();
  context.roundRect(-92, -164, 184, 328, 18);
  context.fill();
  context.fillStyle = color;
  for (let index = 0; index < 3; index += 1) {
    const y = -100 + index * 75 + Math.sin(time * 5 + index) * 7;
    context.beginPath();
    context.roundRect(-68, y, 136, 48, 12);
    context.fill();
    context.fillStyle = 'rgba(7, 16, 25, 0.76)';
    context.beginPath();
    context.arc(-48, y + 24, 8, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = color;
  }
  context.restore();
}

function drawPauseProp(context, color, time) {
  const centerY = 560;
  context.save();
  context.shadowColor = color;
  context.shadowBlur = 30;
  context.strokeStyle = color;
  context.lineWidth = 9;
  for (let wave = 0; wave < 5; wave += 1) {
    const x = WIDTH / 2 - 150 + wave * 75;
    const height = 50 + Math.sin(time * 3 + wave * 0.8) * 34;
    context.beginPath();
    context.moveTo(x, centerY - height);
    context.bezierCurveTo(x - 20, centerY - height / 2, x + 20, centerY + height / 2, x, centerY + height);
    context.stroke();
  }
  context.restore();
  context.fillStyle = 'rgba(6, 14, 24, 0.76)';
  context.beginPath();
  context.arc(WIDTH / 2, centerY, 62, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = color;
  context.fillRect(WIDTH / 2 - 23, centerY - 28, 14, 56);
  context.fillRect(WIDTH / 2 + 9, centerY - 28, 14, 56);
}

function drawHabitProp(context, color, time) {
  const centerX = WIDTH / 2;
  const centerY = 570;
  context.save();
  context.strokeStyle = rgba(color, 0.65);
  context.lineWidth = 7;
  context.beginPath();
  context.arc(centerX, centerY, 150 + Math.sin(time * 2) * 8, -0.5, Math.PI * 1.65);
  context.stroke();
  context.beginPath();
  context.moveTo(centerX + 140, centerY - 110);
  context.lineTo(centerX + 158, centerY - 153);
  context.lineTo(centerX + 108, centerY - 145);
  context.stroke();
  context.shadowColor = color;
  context.shadowBlur = 24;
  context.fillStyle = color;
  context.beginPath();
  context.arc(centerX, centerY + 45, 28, 0, Math.PI * 2);
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = 9;
  context.beginPath();
  context.moveTo(centerX, centerY + 20);
  context.bezierCurveTo(centerX - 40, centerY - 30, centerX - 36, centerY - 102, centerX - 8, centerY - 116);
  context.moveTo(centerX, centerY - 44);
  context.bezierCurveTo(centerX + 18, centerY - 104, centerX + 67, centerY - 112, centerX + 76, centerY - 74);
  context.stroke();
  context.restore();
}

function drawTimeProp(context, color, time) {
  const centerX = WIDTH / 2;
  const centerY = 565;
  context.save();
  context.shadowColor = color;
  context.shadowBlur = 25;
  context.strokeStyle = color;
  context.lineWidth = 10;
  context.beginPath();
  context.arc(centerX, centerY, 150, 0, Math.PI * 2);
  context.stroke();
  context.shadowBlur = 0;
  for (let tick = 0; tick < 12; tick += 1) {
    const angle = (tick / 12) * Math.PI * 2;
    const inner = tick % 3 === 0 ? 123 : 133;
    context.beginPath();
    context.moveTo(centerX + Math.cos(angle) * inner, centerY + Math.sin(angle) * inner);
    context.lineTo(centerX + Math.cos(angle) * 140, centerY + Math.sin(angle) * 140);
    context.stroke();
  }
  const angle = time * 0.8;
  context.lineWidth = 12;
  context.beginPath();
  context.moveTo(centerX, centerY);
  context.lineTo(centerX + Math.cos(angle) * 82, centerY + Math.sin(angle) * 82);
  context.moveTo(centerX, centerY);
  context.lineTo(centerX + Math.cos(angle * 0.21 - 1) * 58, centerY + Math.sin(angle * 0.21 - 1) * 58);
  context.stroke();
  context.restore();
}

function drawChoiceProp(context, color, time) {
  const centerX = WIDTH / 2;
  const centerY = 560;
  context.save();
  context.strokeStyle = color;
  context.lineWidth = 10;
  context.shadowColor = color;
  context.shadowBlur = 22;
  context.beginPath();
  context.moveTo(centerX, centerY + 170);
  context.bezierCurveTo(centerX - 12, centerY + 40, centerX - 145, centerY + 15, centerX - 155, centerY - 155);
  context.moveTo(centerX, centerY + 170);
  context.bezierCurveTo(centerX + 12, centerY + 40, centerX + 145, centerY + 15, centerX + 155, centerY - 155);
  context.stroke();
  context.fillStyle = rgba(color, 0.45 + Math.sin(time * 3) * 0.18);
  for (const side of [-1, 1]) {
    context.beginPath();
    context.arc(centerX + side * 155, centerY - 160, 25, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

function drawIllustratedPerson(context, x, groundY, scale, color, facing = 1, gesture = 0) {
  context.save();
  context.translate(x, groundY);
  context.scale(scale * facing, scale);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.fillStyle = color;
  context.strokeStyle = color;
  context.lineWidth = 28;
  context.beginPath();
  context.ellipse(0, -246, 48, 58, 0, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.roundRect(-55, -178, 110, 150, 34);
  context.fill();
  context.beginPath();
  context.moveTo(-26, -38);
  context.lineTo(-42, 0);
  context.moveTo(26, -38);
  context.lineTo(42, 0);
  context.stroke();
  context.beginPath();
  context.moveTo(-48, -158);
  context.quadraticCurveTo(-88, -108, -68 + gesture, -74);
  context.moveTo(48, -158);
  context.quadraticCurveTo(88, -108, 72 + gesture, -142);
  context.stroke();
  context.fillStyle = color;
  context.beginPath();
  context.arc(-68 + gesture, -74, 15, 0, Math.PI * 2);
  context.arc(72 + gesture, -142, 15, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = '#F7E5CB';
  context.beginPath();
  context.arc(-14, -254, 5, 0, Math.PI * 2);
  context.arc(14, -254, 5, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = '#101820';
  context.beginPath();
  context.arc(-12, -254, 2, 0, Math.PI * 2);
  context.arc(16, -254, 2, 0, Math.PI * 2);
  context.fill();
  context.strokeStyle = '#F7E5CB';
  context.lineWidth = 4;
  context.beginPath();
  context.moveTo(-10, -226);
  context.quadraticCurveTo(0, -220, 10, -226);
  context.stroke();
  context.restore();
}

function drawFacingCharacters(context, color, time) {
  context.save();
  context.fillStyle = 'rgba(3, 10, 18, 0.58)';
  context.beginPath();
  context.ellipse(WIDTH / 2, 800, 270, 34, 0, 0, Math.PI * 2);
  context.fill();
  drawIllustratedPerson(context, 235, 815, 0.72, '#213346', 1, Math.sin(time * 2) * 7);
  drawIllustratedPerson(context, 485, 815, 0.72, '#344252', -1, Math.cos(time * 2) * 7);
  context.restore();
  drawPauseProp(context, color, time);
}

function drawNeuralPathways(context, color, time) {
  const centerX = WIDTH / 2;
  const centerY = 560;
  context.save();
  context.globalAlpha = 0.5;
  context.strokeStyle = color;
  context.lineWidth = 7;
  for (let pathIndex = 0; pathIndex < 7; pathIndex += 1) {
    const side = pathIndex % 2 ? 1 : -1;
    const startX = centerX + side * 24;
    const startY = centerY - 38 + pathIndex * 12;
    const endX = centerX + side * (120 + pathIndex * 8);
    const endY = centerY - 160 + pathIndex * 54;
    context.beginPath();
    context.moveTo(startX, startY);
    context.bezierCurveTo(centerX + side * 92, startY - 35, centerX + side * 52, endY + 36, endX, endY);
    context.stroke();
    context.fillStyle = color;
    context.beginPath();
    context.arc(endX, endY, 8 + Math.sin(time * 3 + pathIndex) * 2, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
  drawIllustratedPerson(context, 270, 805, 0.72, '#253649', 1, Math.sin(time) * 6);
  context.save();
  context.fillStyle = '#0C1722';
  context.beginPath();
  context.ellipse(450, 555, 105, 88, 0, 0, Math.PI * 2);
  context.fill();
  context.restore();
}

function drawBalanceScales(context, color, time) {
  const centerX = WIDTH / 2 + 38;
  const sway = Math.sin(time * 1.2) * 12;
  context.save();
  context.strokeStyle = '#E5C88A';
  context.fillStyle = '#D6AF66';
  context.lineWidth = 12;
  context.lineCap = 'round';
  context.beginPath();
  context.moveTo(centerX, 445);
  context.lineTo(centerX, 770);
  context.moveTo(centerX - 100, 770);
  context.lineTo(centerX + 100, 770);
  context.moveTo(centerX - 175, 505 + sway);
  context.lineTo(centerX + 175, 505 - sway);
  context.stroke();
  context.beginPath();
  context.arc(centerX, 450, 20, 0, Math.PI * 2);
  context.fill();
  for (const side of [-1, 1]) {
    const anchorX = centerX + side * 150;
    const drop = side * sway * 0.45;
    context.beginPath();
    context.moveTo(anchorX, 508 - drop);
    context.lineTo(anchorX - 48, 625 - drop);
    context.moveTo(anchorX, 508 - drop);
    context.lineTo(anchorX + 48, 625 - drop);
    context.stroke();
    context.beginPath();
    context.ellipse(anchorX, 630 - drop, 64, 15, 0, 0, Math.PI);
    context.fill();
    context.fillStyle = side < 0 ? color : '#F4D887';
    context.beginPath();
    context.arc(anchorX, 585 - drop, 23 + Math.sin(time * 2 + side) * 3, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#D6AF66';
  }
  context.restore();
  drawIllustratedPerson(context, 175, 815, 0.66, '#26394D', 1, Math.sin(time * 1.4) * 10);
}

function drawAscendingSteps(context, color, time, chessTheme = false) {
  context.save();
  context.fillStyle = 'rgba(17, 33, 47, 0.98)';
  for (let step = 0; step < 5; step += 1) {
    const x = 170 + step * 73;
    const y = 770 - step * 68;
    context.fillStyle = 'rgba(6, 14, 23, 0.72)';
    context.beginPath();
    context.moveTo(x, y + 42);
    context.lineTo(x + 92, y + 42);
    context.lineTo(x + 92, y + 74);
    context.lineTo(x, y + 74);
    context.closePath();
    context.fill();
    context.fillStyle = 'rgba(17, 33, 47, 0.98)';
    context.beginPath();
    context.roundRect(x, y, 92, 48, 8);
    context.fill();
    context.fillStyle = color;
    context.globalAlpha = 0.22 + step * 0.12;
    context.fillRect(x + 5, y + 5, 82, 8);
    context.globalAlpha = 1;
    context.fillStyle = 'rgba(17, 33, 47, 0.95)';
  }
  if (chessTheme) {
    context.fillStyle = 'rgba(4, 10, 17, 0.92)';
    context.beginPath();
    context.moveTo(448, 455);
    context.lineTo(544, 420);
    context.lineTo(628, 454);
    context.lineTo(530, 490);
    context.closePath();
    context.fill();
    context.strokeStyle = color;
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(448, 455);
    context.lineTo(544, 420);
    context.lineTo(628, 454);
    context.lineTo(530, 490);
    context.closePath();
    context.stroke();
    context.strokeStyle = 'rgba(226, 197, 138, 0.52)';
    context.lineWidth = 2;
    for (let tile = 1; tile < 4; tile += 1) {
      const offset = tile / 4;
      context.beginPath();
      context.moveTo(448 + (544 - 448) * offset, 455 + (420 - 455) * offset);
      context.lineTo(530 + (628 - 530) * offset, 490 + (454 - 490) * offset);
      context.moveTo(544 + (628 - 544) * offset, 420 + (454 - 420) * offset);
      context.lineTo(448 + (530 - 448) * offset, 455 + (490 - 455) * offset);
      context.stroke();
    }
    context.fillStyle = '#E8C878';
    context.beginPath();
    context.ellipse(555, 414, 15, 10, 0, 0, Math.PI * 2);
    context.moveTo(540, 420);
    context.quadraticCurveTo(535, 380, 555, 374);
    context.quadraticCurveTo(575, 380, 570, 420);
    context.closePath();
    context.fill();
    context.beginPath();
    context.ellipse(555, 420, 26, 7, 0, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
  drawIllustratedPerson(context, 490 + Math.sin(time * 1.8) * 8, 500, 0.62, '#E2C58A', -1, Math.sin(time * 2) * 12);
}

function drawLockedTrap(context, color, time) {
  context.save();
  context.strokeStyle = 'rgba(190, 207, 220, 0.74)';
  context.lineWidth = 12;
  context.beginPath();
  context.roundRect(335, 440, 225, 300, 24);
  context.stroke();
  for (let bar = 1; bar < 5; bar += 1) {
    context.beginPath();
    context.moveTo(335 + bar * 37, 450);
    context.lineTo(335 + bar * 37, 730);
    context.stroke();
  }
  context.fillStyle = color;
  context.beginPath();
  context.roundRect(415, 575, 72, 64, 12);
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = 10;
  context.beginPath();
  context.arc(451, 572, 25, Math.PI, 0);
  context.stroke();
  context.fillStyle = '#172432';
  context.beginPath();
  context.arc(451, 604, 7, 0, Math.PI * 2);
  context.fill();
  context.restore();
  drawIllustratedPerson(context, 245, 815, 0.7, '#324255', 1, Math.sin(time * 2) * 12);
}

function drawRevealScene(context, color, time) {
  const pulse = 0.88 + Math.sin(time * 1.7) * 0.08;
  context.save();
  context.globalAlpha = 0.12 * pulse;
  context.beginPath();
  context.moveTo(500, 315);
  context.lineTo(245, 795);
  context.lineTo(610, 795);
  context.closePath();
  context.fillStyle = color;
  context.fill();
  context.globalAlpha = 1;
  context.fillStyle = '#172535';
  context.beginPath();
  context.roundRect(215, 650, 400, 118, 18);
  context.fill();
  context.strokeStyle = color;
  context.lineWidth = 7;
  context.beginPath();
  context.roundRect(215, 650, 400, 118, 18);
  context.stroke();
  context.fillStyle = 'rgba(226, 197, 138, 0.85)';
  context.beginPath();
  context.ellipse(418, 636, 103, 13, 0, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = color;
  context.save();
  context.translate(360, 540 + Math.sin(time * 1.6) * 5);
  context.rotate(-0.08);
  context.beginPath();
  context.arc(-34, 0, 24 * pulse, Math.PI * 0.5, Math.PI * 1.5);
  context.lineTo(48, -30);
  context.lineTo(58, 0);
  context.lineTo(48, 30);
  context.closePath();
  context.fill();
  context.beginPath();
  context.arc(-34, 0, 12, 0, Math.PI * 2);
  context.fillStyle = '#142130';
  context.fill();
  context.beginPath();
  context.arc(25, 0, 12, 0, Math.PI * 2);
  context.fill();
  context.strokeStyle = '#142130';
  context.lineWidth = 5;
  context.beginPath();
  context.moveTo(-58, 0);
  context.lineTo(62, 0);
  context.stroke();
  context.restore();
  context.strokeStyle = color;
  context.lineWidth = 13;
  context.beginPath();
  context.arc(478, 548, 30 * pulse, 0, Math.PI * 2);
  context.moveTo(508, 548);
  context.lineTo(576, 548);
  context.lineTo(576, 565);
  context.moveTo(548, 548);
  context.lineTo(548, 562);
  context.moveTo(565, 548);
  context.lineTo(565, 559);
  context.stroke();
  context.fillStyle = 'rgba(255, 224, 120, 0.16)';
  context.beginPath();
  context.ellipse(430, 548, 198, 185, 0, 0, Math.PI * 2);
  context.fill();
  context.restore();
  drawIllustratedPerson(context, 225, 815, 0.72, '#33475A', 1, 24 + Math.sin(time * 1.4) * 8);
}

const FALLBACK_ENVIRONMENTS = [
  'studio_spotlight',
  'mind_room',
  'crossroads',
  'clock_tower',
  'city_night',
];
const FALLBACK_ACTIONS = [
  'pointing',
  'thinking_chin',
  'shielding',
  'celebrating',
  'reaching',
];
const FALLBACK_FRAMINGS = [
  { name: 'close_up_portrait', characterX: 350, groundY: 925, characterScale: 1.62, facing: 1, propX: 485, propY: 620, propScale: 0.85 },
  {
    name: 'two_character_interaction',
    characterX: 225,
    groundY: 925,
    characterScale: 1.5,
    facing: 1,
    secondCharacterX: 520,
    secondGroundY: 900,
    secondCharacterScale: 1.18,
    propX: 380,
    propY: 640,
    propScale: 0.88,
  },
  {
    name: 'over_the_shoulder_spotlight',
    characterX: 250,
    groundY: 925,
    characterScale: 1.5,
    facing: 1,
    secondCharacterX: 575,
    secondGroundY: 900,
    secondCharacterScale: 1.12,
    propX: 455,
    propY: 610,
    propScale: 0.82,
  },
  { name: 'dramatic_zoomed_prop', characterX: 220, groundY: 925, characterScale: 1.5, facing: 1, propX: 490, propY: 600, propScale: 0.9 },
];
const FALLBACK_SEMANTICS = [
  {
    name: 'phone_ping',
    pattern: /(?:phone|mobile|ping|notification|message|screen|call|फोन|मोबाइल|सूचना|घंटी)/iu,
    environment: 'mind_room',
    prop: 'glowing_phone',
    action: 'reaching',
    emotion: 'realization',
  },
  {
    name: 'mistake_bias_mirror',
    pattern: /(?:galti|galat|mistake|bias|mirror|aaina|ayna|भूल|गलती|गलत|पक्षपात|आईना|आइना)/iu,
    environment: 'studio_spotlight',
    prop: 'spotlight_mirror',
    action: 'thinking_chin',
    emotion: 'tense',
  },
  {
    name: 'choice_scale',
    pattern: /(?:choice|choose|option|scale|balance|faisla|chun|raasta|rasta|vikalp|santulan|तराजू|फैसला|चुनाव)/iu,
    environment: 'crossroads',
    prop: 'golden_scale',
    action: 'pointing',
    emotion: 'thinking',
  },
  {
    name: 'habit_step',
    pattern: /(?:habit|aadat|routine|step|kadam|seedhi|repeat|आदत|कदम|सीढ़ी)/iu,
    environment: 'crossroads',
    prop: null,
    action: 'reaching',
    emotion: 'confident',
  },
  {
    name: 'time_waqt',
    pattern: /(?:time|waqt|samay|clock|ghadi|hour|deadline|समय|वक्त|घड़ी)/iu,
    environment: 'clock_tower',
    prop: 'hourglass',
    action: 'shielding',
    emotion: 'tense',
  },
  {
    name: 'focus_blind_spot',
    pattern: /(?:focus|blind|spot|dhyan|nazar|saamne|samne|chhupa|छुपा|ध्यान|नज़र|सामने)/iu,
    environment: 'studio_spotlight',
    prop: null,
    action: 'shielding',
    emotion: 'realization',
  },
];

export function buildKeywordScenePlan(scene, sceneSeed = '', beatIndex = 0) {
  const narration = String(scene.narration || scene.narrationSlice || '');
  const text = narration.toLowerCase();
  const seed = String(sceneSeed || 'dimag-cinematic');
  const index = Math.max(0, Math.floor(safeNumber(beatIndex)));
  const cycle = (items, salt) => items[(hashString(`${seed}:${salt}`) + index) % items.length];
  const semantic = FALLBACK_SEMANTICS.find(({ pattern }) => pattern.test(text));
  const thinking = /(?:thought|focus|brain|dimaag|dimag|soch|mann|vichaar|vichar|दिमाग|सोच)/iu.test(text);
  const emotion = /(?:win|success|jeet|manzil|confident|safal|जीत|सफल)/iu.test(text)
    ? 'confident'
    : /(?:realiz|samajh|seekh|aha|sach|reveal|roshni|samjha|समझ|सीख|सच)/iu.test(text)
      ? 'realization'
      : /(?:fear|danger|trap|locked|lock|cage|pressure|darr|khatra|jaal|bandhan|जाल|डर|ताला)/iu.test(text)
        ? 'tense'
        : thinking
          ? 'thinking'
          : 'neutral';
  return {
    semantic: semantic?.name ?? 'general_story',
    environment: semantic?.environment ?? cycle(FALLBACK_ENVIRONMENTS, 'environment'),
    prop: semantic ? semantic.prop : null,
    action: semantic?.action ?? cycle(FALLBACK_ACTIONS, 'action'),
    framing: cycle(FALLBACK_FRAMINGS, 'framing'),
    emotion: semantic?.emotion ?? emotion,
  };
}

function drawFallbackStageCue(context, plan, framing, localTime, accent) {
  context.save();
  context.lineCap = 'round';
  context.lineJoin = 'round';
  if (plan.semantic === 'focus_blind_spot') {
    const beam = context.createLinearGradient(360, 250, 360, 900);
    beam.addColorStop(0, rgba(accent, 0.3));
    beam.addColorStop(1, rgba(accent, 0.015));
    context.fillStyle = beam;
    context.beginPath();
    context.moveTo(300, 250);
    context.lineTo(610, 900);
    context.lineTo(115, 900);
    context.closePath();
    context.fill();
    const blindSpot = context.createRadialGradient(545, 550, 12, 545, 550, 150);
    blindSpot.addColorStop(0, 'rgba(2, 8, 15, 0.72)');
    blindSpot.addColorStop(1, 'rgba(2, 8, 15, 0)');
    context.fillStyle = blindSpot;
    context.beginPath();
    context.arc(545, 550, 150, 0, Math.PI * 2);
    context.fill();
  } else if (plan.semantic === 'phone_ping') {
    context.strokeStyle = rgba(accent, 0.74);
    context.lineWidth = 9;
    for (let ring = 0; ring < 3; ring += 1) {
      const radius = 110 + ring * 48 + Math.sin(localTime * 5 + ring) * 8;
      context.globalAlpha = 0.8 - ring * 0.2;
      context.beginPath();
      context.arc(framing.propX, framing.propY, radius, -0.75, 0.75);
      context.stroke();
      context.beginPath();
      context.arc(framing.propX, framing.propY, radius, Math.PI - 0.75, Math.PI + 0.75);
      context.stroke();
    }
  } else if (plan.semantic === 'mistake_bias_mirror') {
    context.strokeStyle = rgba(accent, 0.6);
    context.lineWidth = 13;
    context.beginPath();
    context.roundRect(framing.propX - 115, framing.propY - 185, 230, 370, 82);
    context.stroke();
    context.fillStyle = rgba(accent, 0.1);
    context.beginPath();
    context.ellipse(framing.propX, framing.propY, 92, 150, 0, 0, Math.PI * 2);
    context.fill();
  } else if (plan.semantic === 'choice_scale') {
    context.strokeStyle = rgba(accent, 0.62);
    context.lineWidth = 17;
    context.beginPath();
    context.moveTo(360, 890);
    context.lineTo(360, 790);
    context.lineTo(200, 650);
    context.moveTo(360, 790);
    context.lineTo(530, 630);
    context.stroke();
    for (const [x, y] of [[200, 650], [530, 630]]) {
      context.beginPath();
      context.moveTo(x, y);
      context.lineTo(x + (x < 360 ? 42 : -42), y - 4);
      context.moveTo(x, y);
      context.lineTo(x + (x < 360 ? 20 : -20), y - 38);
      context.stroke();
    }
  } else if (plan.semantic === 'habit_step') {
    context.fillStyle = rgba(accent, 0.36);
    context.strokeStyle = rgba(accent, 0.74);
    context.lineWidth = 8;
    for (let step = 0; step < 5; step += 1) {
      const x = 340 + step * 52;
      const y = 880 - step * 62;
      context.beginPath();
      context.roundRect(x, y, 122, 78, 10);
      context.fill();
      context.stroke();
    }
  } else if (plan.semantic === 'time_waqt') {
    context.strokeStyle = rgba(accent, 0.54);
    context.lineWidth = 10;
    context.beginPath();
    context.arc(framing.propX, framing.propY, 205, 0, Math.PI * 2);
    context.stroke();
    for (let tick = 0; tick < 12; tick += 1) {
      const angle = (tick / 12) * Math.PI * 2;
      const innerX = framing.propX + Math.cos(angle) * 180;
      const innerY = framing.propY + Math.sin(angle) * 180;
      const outerX = framing.propX + Math.cos(angle) * 205;
      const outerY = framing.propY + Math.sin(angle) * 205;
      context.beginPath();
      context.moveTo(innerX, innerY);
      context.lineTo(outerX, outerY);
      context.stroke();
    }
  } else {
    context.fillStyle = rgba(accent, 0.24);
    context.beginPath();
    context.ellipse(360, 900, 290, 42 + Math.sin(localTime * 2) * 6, 0, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

function drawFallbackArtwork(context, scene, colors, localTime, progress = 0, sceneSeed = '', beatIndex = 0) {
  const narration = String(scene.narration || scene.narrationSlice || '');
  const text = narration.toLowerCase();
  const accent = colors[2];
  const plan = buildKeywordScenePlan(scene, sceneSeed, beatIndex);
  const { framing } = plan;
  drawStoryEnvironment(context, {
    kind: plan.environment,
    accent,
    secondary: colors[1],
    time: localTime,
  });
  drawFallbackStageCue(context, plan, framing, localTime, accent);
  if (plan.prop) {
    drawStoryProp(context, {
      kind: plan.prop,
      x: framing.propX,
      y: framing.propY - progress * 10,
      scale: framing.propScale,
      accent,
      time: localTime,
    });
  }
  if (framing.secondCharacterX) {
    drawCartoonCharacter(context, {
      x: framing.secondCharacterX,
      groundY: framing.secondGroundY,
      scale: framing.secondCharacterScale,
      facing: -1,
      gazeX: -5,
      emotion: plan.semantic === 'mistake_bias_mirror' ? 'tense' : 'thinking',
      action: plan.semantic === 'phone_ping' ? 'reaching' : 'shielding',
      jacket: plan.semantic === 'mistake_bias_mirror' ? '#69506D' : '#26394D',
      accent,
      time: localTime + 0.3,
    });
  } else if (plan.semantic === 'mistake_bias_mirror') {
    drawCartoonCharacter(context, {
      x: 555,
      groundY: 900,
      scale: 1.12,
      facing: -1,
      gazeX: -5,
      emotion: 'tense',
      action: 'thinking_chin',
      jacket: '#69506D',
      accent,
      time: localTime + 0.3,
    });
  }
  const stepProgress = plan.semantic === 'habit_step' ? progress * 65 : 0;
  drawCartoonCharacter(context, {
    x: framing.characterX + Math.sin(localTime * 1.1) * 5 + stepProgress,
    groundY: framing.groundY - stepProgress,
    scale: framing.characterScale,
    facing: framing.facing,
    gazeX: 6,
    emotion: plan.emotion,
    action: plan.action,
    accent,
    time: localTime,
  });
  if (!framing.secondCharacterX && /(?:pause|silence|silent|listen|talk|conversation|khamosh|chup|sannata|baat|suno|खामोश|चुप|सन्नाटा)/iu.test(text)) {
    drawCartoonCharacter(context, {
      x: 520,
      groundY: 858,
      scale: 1.08,
      facing: -1,
      gazeX: -4,
      emotion: 'thinking',
      action: 'thinking_chin',
      jacket: '#455365',
      accent,
      time: localTime + 0.3,
    });
  }
}

export function normalizeHookText(text, maxCharacters = 48) {
  const limit = Math.max(1, Math.floor(safeNumber(maxCharacters, 48)));
  const clean = String(text || '')
    .replace(/\.{2,}|…/gu, ' ')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const words = clean.split(/\s+/u).filter(Boolean);
  let result = '';
  for (const word of words.slice(0, 4)) {
    const candidate = result ? `${result} ${word}` : word;
    if (Array.from(candidate).length > limit) break;
    result = candidate;
  }
  return result.split(/\s+/u).filter(Boolean).length >= 3
    ? result
    : 'Yeh baat jaan lo';
}

function drawHookBanner(context, text) {
  const hook = normalizeHookText(text);
  if (!hook) return;
  let fontSize = 54;
  context.save();
  context.font = `800 ${fontSize}px Arial`;
  const maxWidth = WIDTH - 96;
  const longestWord = Math.max(...hook.split(/\s+/u).map((word) => context.measureText(word).width));
  fontSize = clamp(Math.floor(fontSize * maxWidth / Math.max(1, longestWord)), 24, 54);
  context.font = `800 ${fontSize}px Arial`;
  const lines = [];
  let current = '';
  for (const word of hook.split(/\s+/u).filter(Boolean)) {
    const next = current ? `${current} ${word}` : word;
    if (context.measureText(next).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  const lineHeight = fontSize;
  const top = 72;
  const height = 18 + lines.length * lineHeight;
  context.fillStyle = 'rgba(4, 10, 18, 0.76)';
  context.strokeStyle = 'rgba(255, 224, 120, 0.58)';
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(32, top, WIDTH - 64, height, 22);
  context.fill();
  context.stroke();
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  lines.forEach((line, index) => {
    context.lineWidth = 7;
    context.lineJoin = 'round';
    context.strokeStyle = 'rgba(0, 0, 0, 0.88)';
    context.strokeText(line, WIDTH / 2, top + 9 + lineHeight * (index + 0.5));
    context.fillStyle = '#FFFFFF';
    context.fillText(line, WIDTH / 2, top + 9 + lineHeight * (index + 0.5));
  });
  context.restore();
}

function drawCaption(context, cue, storyTime) {
  const words = cue.words || String(cue.text || '').split(/\s+/u).map((text) => ({ text }));
  if (!words.length) return;
  context.save();
  const fontSize = 58;
  const gap = 13;
  context.font = `800 ${fontSize}px Arial`;
  const rows = [];
  let row = [];
  let rowWidth = 0;
  for (const word of words) {
    const width = context.measureText(word.text).width;
    const nextWidth = rowWidth + width + (row.length ? gap : 0);
    if (nextWidth > WIDTH - 72 && row.length) {
      rows.push(row);
      row = [];
      rowWidth = 0;
    }
    row.push({ ...word, width });
    rowWidth += width + (row.length > 1 ? gap : 0);
  }
  if (row.length) rows.push(row);
  const lineHeight = fontSize + 10;
  const height = 28 + rows.length * lineHeight;
  const top = HEIGHT - 178 - height;
  context.fillStyle = 'rgba(3, 8, 14, 0.78)';
  context.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(26, top, WIDTH - 52, height, 18);
  context.fill();
  context.stroke();
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  rows.forEach((lineWords, lineIndex) => {
    const totalWidth = lineWords.reduce((total, word) => total + word.width, 0) + gap * (lineWords.length - 1);
    let x = (WIDTH - totalWidth) / 2;
    for (const word of lineWords) {
      const active = Number.isFinite(word.start) && storyTime >= word.start && storyTime < word.end;
      const textX = x + word.width / 2;
      const textY = top + 14 + lineHeight * (lineIndex + 0.5);
      context.lineWidth = 8;
      context.lineJoin = 'round';
      context.strokeStyle = 'rgba(0, 0, 0, 0.9)';
      context.strokeText(word.text, textX, textY);
      context.fillStyle = active ? '#FFE600' : '#FFFFFF';
      context.fillText(word.text, textX, textY);
      x += word.width + gap;
    }
  });
  context.restore();
}

function createFrameCanvas() {
  const canvas = createCanvas(OUTPUT_WIDTH, OUTPUT_HEIGHT);
  const context = canvas.getContext('2d');
  context.scale(OUTPUT_WIDTH / WIDTH, OUTPUT_HEIGHT / HEIGHT);
  return { canvas, context };
}

function renderSceneCanvas(scene, localTime, duration, options = {}) {
  const sceneIndex = Math.max(0, Math.floor(safeNumber(options.sceneIndex)));
  const sceneSeed = String(options.sceneSeed || 'dimag-cinematic');
  let { canvas, context } = createFrameCanvas();
  const colors = scene.backdrop?.colors?.every(isHexColor)
    ? scene.backdrop.colors
    : createFallbackPalette(sceneIndex, '', scene.narration || scene.narrationSlice, sceneSeed);
  const progress = clamp01(localTime / Math.max(0.001, duration));
  const noise = getNoise(sceneSeed);
  const motion = createCameraMotion(localTime, sceneIndex, noise);

  drawAtmosphere(context, colors, localTime, noise);
  context.save();
  applyParallaxTransform(context, motion);
  context.save();
  context.beginPath();
  context.rect(SAFE_ZONE.x, SAFE_ZONE.y, SAFE_ZONE.width, SAFE_ZONE.height);
  context.clip();
  const renderedGeneratedScene = scene.code
    ? executeSceneCode(scene, context, localTime, progress)
    : false;
  if (!renderedGeneratedScene) {
    drawFallbackArtwork(context, scene, colors, localTime, progress, sceneSeed, sceneIndex);
  }
  context.restore();
  context.restore();

  drawForegroundPolish(context, colors, localTime, noise, sceneIndex);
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
    const currentCanvas = canvas;
    const transitionFrame = createFrameCanvas();
    transitionFrame.context.fillStyle = SCENE_TRANSITION_BACKDROP;
    transitionFrame.context.fillRect(0, 0, WIDTH, HEIGHT);
    transitionFrame.context.save();
    transitionFrame.context.globalAlpha = 1 - transitionProgress;
    transitionFrame.context.drawImage(previousCanvas, 0, 0, WIDTH, HEIGHT);
    transitionFrame.context.restore();
    transitionFrame.context.save();
    transitionFrame.context.globalAlpha = transitionProgress;
    transitionFrame.context.drawImage(currentCanvas, 0, 0, WIDTH, HEIGHT);
    transitionFrame.context.restore();
    canvas = transitionFrame.canvas;
    context = transitionFrame.context;
  }

  drawCinematicVignette(context);
  const storyTime = safeNumber(options.storyTime, localTime);
  if (!options.skipOverlays && options.hookText && storyTime < 2) {
    drawHookBanner(context, normalizeHookText(options.hookText));
  }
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
  if (!scene || typeof scene !== 'object') {
    throw new Error('A scene object is required to render a frame');
  }
  const safeDuration = Math.max(0.001, safeNumber(duration, 6));
  const canvas = renderSceneCanvas(
    scene,
    Math.max(0, safeNumber(localTime)),
    safeDuration,
    { ...overlays, sceneIndex, sceneSeed: overlays.sceneSeed },
  );
  return canvas.toBuffer(
    'image/jpeg',
    Math.max(6, Math.min(90, Math.round(safeNumber(quality, FRAME_QUALITY)))),
  );
}

export function splitCaptionBeats(subtitleBeats = []) {
  return groupSubtitleBeats(subtitleBeats);
}

export function createAssSubtitleContent(
  subtitleBeats = [],
  clipStart = 0,
  clipEnd = Number.POSITIVE_INFINITY,
  options = {},
) {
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
    `Dialogue: 0,${formatTime(cue.start)},${formatTime(cue.end)},Caption,,0,0,0,,${cue.text.replace(/[{}]/gu, '\\$&')}`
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

  let totalBytes = 0;
  const mediaPath = path.join(tempDir, 'vector-story-%06d.jpg');
  for (let sceneIndex = 0; sceneIndex < segments.length; sceneIndex += 1) {
    const scene = segments[sceneIndex];
    const boundary = boundaries[sceneIndex];
    const frameCount = boundary.endFrame - boundary.startFrame;
    if (frameCount <= 0) throw new Error(`Cinematic scene ${sceneIndex + 1} has no frames`);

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
      for (const quality of FRAME_FALLBACK_QUALITIES) {
        if (totalBytes + frame.length < MAX_TEMP_FRAME_BYTES) break;
        frame = renderVectorSceneFrame(
          scene,
          sceneIndex,
          localTime,
          scene.end - scene.start,
          quality,
          overlays,
        );
      }
      if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
        throw new Error(`Cinematic story frames exceed the ${MAX_TEMP_FRAME_BYTES}-byte temporary-frame budget`);
      }
      const framePath = path.join(tempDir, `vector-story-${String(globalFrame).padStart(6, '0')}.jpg`);
      await fs.writeFile(framePath, frame);
      totalBytes += frame.length;
    }
  }

  const renderedScenes = [{
    start: 0,
    end: durationSeconds,
    narration: segments.map(({ narration }) => narration).join(' '),
    mediaPath,
    mediaType: 'frames',
    frameRate: FPS,
    frameCount: totalFrames,
    frameBytes: totalBytes,
    cameraMotion: false,
    overlaysBaked: true,
  }];
  console.info('[visuals] Cinematic story frames rendered', {
    sceneCount: segments.length,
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
  let scenePlan = normalizeSceneCode(
    sceneCode,
    script,
    durationSeconds,
    visualMood,
    subtitleBeats,
    sceneSeed,
  );
  let visualMode = scenePlan
    ? (sceneCode ? 'provided-scene-code' : 'gemini-canvas')
    : null;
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
      scenePlan = normalizeSceneCode(
        candidate,
        script,
        durationSeconds,
        visualMood,
        subtitleBeats,
        sceneSeed,
      );
      if (scenePlan) visualMode = 'gemini-canvas';
    } catch (error) {
      console.warn(
        `[visuals] Gemini cinematic scene generation failed; using narration fallback: ${error.message}`,
      );
    }
  }

  if (!scenePlan) {
    scenePlan = createFallbackPlan(script, durationSeconds, visualMood, subtitleBeats, sceneSeed);
    visualMode = 'offline-keyword-fallback';
  }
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
    visualMode,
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
    const { canvas, context } = createFrameCanvas();
    context.drawImage(image, 0, 0, WIDTH, HEIGHT);
    if (hookText && storyTime < 2) drawHookBanner(context, normalizeHookText(hookText));
    const caption = captions.find((cue) => storyTime >= cue.start && storyTime < cue.end);
    if (caption) drawCaption(context, caption, storyTime);
    let frame = canvas.toBuffer('image/jpeg', FRAME_QUALITY);
    if (totalBytes + frame.length >= MAX_TEMP_FRAME_BYTES) {
      frame = canvas.toBuffer('image/jpeg', 10);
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
