import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';

const WIDTH = 720;
const HEIGHT = 1280;
export const CINEMATIC_FRAME_WIDTH = 768;
export const CINEMATIC_FRAME_HEIGHT = 1366;
export const CINEMATIC_FRAME_RATE = 8;
const FRAME_JPEG_QUALITY = 30;
const MAX_TEMP_FRAME_BYTES = 5_000_000;
const MAX_STORY_FRAMES = 192;
const GEOMETRIES = new Set([
  'palace_pillars',
  'mountain_peak',
  'city_night',
  'neural_void',
  'storm_clouds',
  'minimal_studio',
]);
const POSES = new Set([
  'standing',
  'walking',
  'thinking',
  'pointing',
  'reaching_up',
  'stressed_head',
  'meditating',
  'crowded',
]);
const ICONS = new Set([
  'brain_waves',
  'broken_chain',
  'hourglass',
  'chess_king',
  'balance_scale',
  'golden_crown',
  'ladder',
  'lock_key',
  'eye_focus',
  'heart_pulse',
  'target_bullseye',
  'storm_lightning',
  'book_scroll',
]);
const ELEMENT_ANIMATIONS = new Set(['pulse', 'float', 'orbit', 'shake', 'spin']);
const CONNECTOR_TYPES = new Set(['arrow', 'beam', 'divider', 'chain']);
const CONNECTOR_ANIMATIONS = new Set(['flow', 'pulse', 'dash']);
const FALLBACK_PALETTES = [
  ['#08121D', '#243B53', '#E5AE69'],
  ['#100B1B', '#41243B', '#E59467'],
  ['#071613', '#1D4947', '#DFBD73'],
  ['#17100B', '#51331E', '#F0B968'],
  ['#0B1021', '#26345A', '#79C5EE'],
];

function isColor(value) {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
}

function closeEnough(first, second, tolerance = 0.03) {
  return Math.abs(first - second) <= tolerance;
}

function hasAny(text, pattern) {
  return pattern.test(text);
}

function isValidTimedBeat(beat) {
  return Number.isFinite(beat?.start) &&
    Number.isFinite(beat?.end) &&
    beat.start >= 0 &&
    beat.end > beat.start &&
    typeof beat.text === 'string' &&
    Boolean(beat.text.trim());
}

export function createNarrationSegments(script, durationSeconds, subtitleBeats = [], sceneCount) {
  const words = String(script ?? '').trim().split(/\s+/u).filter(Boolean);
  if (!words.length || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Narration scene segmentation requires valid script and duration values.');
  }

  const exactBeatWords = Array.isArray(subtitleBeats)
    ? subtitleBeats.flatMap((beat) =>
        typeof beat?.text === 'string' ? beat.text.trim().split(/\s+/u).filter(Boolean) : [],
      )
    : [];
  const matchingBeatWords = exactBeatWords.join(' ') === words.join(' ');
  const validBeatTiming = Array.isArray(subtitleBeats) &&
    subtitleBeats.length > 0 &&
    subtitleBeats.length <= 30 &&
    subtitleBeats.every(isValidTimedBeat) &&
    closeEnough(subtitleBeats[0].start, 0) &&
    subtitleBeats.every((beat, index) =>
      index === 0 || closeEnough(beat.start, subtitleBeats[index - 1].end),
    ) &&
    closeEnough(subtitleBeats[subtitleBeats.length - 1].end, durationSeconds, 0.05);

  if (matchingBeatWords && validBeatTiming) {
    return subtitleBeats.map((beat) => ({
      start: beat.start,
      end: beat.end,
      narrationSlice: beat.text.trim(),
    }));
  }

  const fallbackCount = sceneCount ?? Math.ceil(durationSeconds / 4);
  const count = Math.min(words.length, fallbackCount);
  if (!Number.isInteger(count) || count < 1 || count > 30) {
    throw new Error('Narration scene segmentation requires between 1 and 30 scenes.');
  }
  return Array.from({ length: count }, (_, index) => {
    const wordStart = Math.floor((words.length * index) / count);
    const wordEnd = Math.floor((words.length * (index + 1)) / count);
    return {
      start: (durationSeconds * wordStart) / words.length,
      end: index === count - 1 ? durationSeconds : (durationSeconds * wordEnd) / words.length,
      narrationSlice: words.slice(wordStart, wordEnd).join(' '),
    };
  });
}

function validActor(actor) {
  return actor &&
    Number.isFinite(actor.x) && actor.x >= 0 && actor.x <= 100 &&
    Number.isFinite(actor.y) && actor.y >= 10 && actor.y <= 100 &&
    Number.isFinite(actor.scale) && actor.scale >= 0.2 && actor.scale <= 1.6 &&
    POSES.has(actor.pose) &&
    typeof actor.highlight === 'boolean' &&
    actor.motion &&
    Number.isFinite(actor.motion.dx) && Math.abs(actor.motion.dx) <= 8 &&
    Number.isFinite(actor.motion.dy) && Math.abs(actor.motion.dy) <= 8 &&
    Number.isFinite(actor.motion.pulse) && actor.motion.pulse >= 0 && actor.motion.pulse <= 0.2;
}

function validElement(element) {
  return element &&
    ICONS.has(element.icon) &&
    Number.isFinite(element.x) && element.x >= 0 && element.x <= 100 &&
    Number.isFinite(element.y) && element.y >= 0 && element.y <= 100 &&
    Number.isFinite(element.size) && element.size >= 5 && element.size <= 28 &&
    isColor(element.color) &&
    ELEMENT_ANIMATIONS.has(element.animation);
}

function validConnector(connector) {
  return connector &&
    CONNECTOR_TYPES.has(connector.type) &&
    [connector.x1, connector.y1, connector.x2, connector.y2]
      .every((coordinate) => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 100) &&
    isColor(connector.color) &&
    CONNECTOR_ANIMATIONS.has(connector.animation);
}

function normalizeCallout(callout) {
  const text = typeof callout?.text === 'string'
    ? callout.text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  const wordCount = text.split(/\s+/u).filter(Boolean).length;
  return wordCount >= 2 && wordCount <= 3 && text.length <= 36 ? { text } : null;
}

export function normalizeSceneCode(candidate, durationSeconds, narrationSegments = []) {
  if (
    !Array.isArray(candidate) ||
    candidate.length !== narrationSegments.length ||
    candidate.length < 1 ||
    candidate.length > 30
  ) {
    return null;
  }

  const scenes = [];
  for (const [index, scene] of candidate.entries()) {
    const expected = narrationSegments[index];
    if (
      !scene ||
      typeof scene.start !== 'number' ||
      typeof scene.end !== 'number' ||
      !closeEnough(scene.start, expected.start) ||
      !closeEnough(scene.end, expected.end) ||
      scene.end <= scene.start ||
      scene.end > durationSeconds + 0.05 ||
      scene.narrationSlice !== expected.narrationSlice ||
      !scene.backdrop ||
      !Array.isArray(scene.backdrop.colors) ||
      scene.backdrop.colors.length !== 3 ||
      !scene.backdrop.colors.every(isColor) ||
      !GEOMETRIES.has(scene.backdrop.geometry) ||
      !Number.isInteger(scene.backdrop.lightRays) ||
      scene.backdrop.lightRays < 0 ||
      scene.backdrop.lightRays > 24 ||
      !Number.isInteger(scene.backdrop.particles) ||
      scene.backdrop.particles < 0 ||
      scene.backdrop.particles > 24 ||
      !Array.isArray(scene.actors) ||
      scene.actors.length < 1 ||
      scene.actors.length > 6 ||
      !scene.actors.every(validActor) ||
      !Array.isArray(scene.elements) ||
      scene.elements.length > 6 ||
      !scene.elements.every(validElement) ||
      !Array.isArray(scene.connectors) ||
      scene.connectors.length > 4 ||
      !scene.connectors.every(validConnector)
    ) {
      return null;
    }

    scenes.push({
      start: expected.start,
      end: expected.end,
      narrationSlice: expected.narrationSlice,
      backdrop: {
        colors: [...scene.backdrop.colors],
        geometry: scene.backdrop.geometry,
        lightRays: scene.backdrop.lightRays,
        particles: scene.backdrop.particles,
      },
      actors: scene.actors.map((actor) => ({
        x: actor.x,
        y: actor.y,
        scale: actor.scale,
        pose: actor.pose,
        highlight: actor.highlight,
        motion: { dx: actor.motion.dx, dy: actor.motion.dy, pulse: actor.motion.pulse },
      })),
      elements: scene.elements.map((element) => ({
        icon: element.icon,
        x: element.x,
        y: element.y,
        size: element.size,
        color: element.color,
        animation: element.animation,
      })),
      connectors: scene.connectors.map((connector) => ({
        type: connector.type,
        x1: connector.x1,
        y1: connector.y1,
        x2: connector.x2,
        y2: connector.y2,
        color: connector.color,
        animation: connector.animation,
      })),
      callout: normalizeCallout(scene.callout),
    });
  }
  if (
    !closeEnough(scenes[0].start, 0) ||
    !closeEnough(scenes.at(-1).end, durationSeconds, 0.05) ||
    scenes.some((scene, index) =>
      index > 0 && !closeEnough(scene.start, scenes[index - 1].end),
    )
  ) {
    return null;
  }
  scenes[scenes.length - 1].end = durationSeconds;
  return scenes;
}

function fallbackElements(text, index, palette) {
  const elements = [];
  const add = (icon, x, y, size, animation = 'pulse') => {
    elements.push({ icon, x, y, size, color: palette[2], animation });
  };
  if (hasAny(text, /\b(time|clock|hour|minute|deadline|wait)\b|waqt|samay|ghadi|समय|घड़ी|वक्त/u)) {
    add('hourglass', 72, 39, 19, 'float');
  }
  if (hasAny(text, /\b(trap|chain|locked|lock|stuck|blocked)\b|jaal|phansa|bandhan|कैद|जाल|फँस/u)) {
    add('broken_chain', 73, 56, 20, 'shake');
    add('lock_key', 28, 43, 13, 'orbit');
  }
  if (hasAny(text, /\b(brain|mind|memory|psychology|think|focus|attention)\b|dimaag|dimag|soch|yaad|mann|दिमाग|सोच|याद|मन/u)) {
    add('brain_waves', 72, 38, 20, 'pulse');
  }
  if (hasAny(text, /\b(success|win|winner|leader|power|king|crown|rise|goal)\b|jeet|safal|raja|taqat|shakti|kamyab|जीत|सफल|राजा|शक्ति|कामयाब/u)) {
    add('golden_crown', 72, 37, 19, 'float');
    add('ladder', 80, 68, 13, 'pulse');
  }
  if (hasAny(text, /\b(choice|choose|decision|versus|vs|but|option|balance)\b|chunav|faisla|lekin|magar|muqabla|चुनाव|फैसला|लेकिन|मगर|मुकाबला/u)) {
    add('balance_scale', 72, 40, 20, 'pulse');
    add('eye_focus', 28, 42, 15, 'pulse');
  }
  if (hasAny(text, /\b(crowd|people|everyone|alone|isolated|different|society)\b|bheed|akela|alag|log|भीड़|अकेला|अलग|लोग/u)) {
    add('target_bullseye', 72, 39, 17, 'orbit');
  }
  if (hasAny(text, /\b(fear|stress|anger|heart|emotion|storm|pressure)\b|darr|dar|tanaav|gussa|dil|डर|तनाव|गुस्सा|दिल/u)) {
    add('storm_lightning', 70, 39, 18, 'shake');
    add('heart_pulse', 30, 43, 14, 'pulse');
  }
  if (hasAny(text, /\b(rule|lesson|learn|wisdom|book|story|secret)\b|niyam|seekh|gyaan|raaz|कहानी|नियम|सीख|ज्ञान|राज़/u)) {
    add('book_scroll', 72, 42, 18, 'float');
  }
  if (!elements.length) {
    add(index % 2 ? 'target_bullseye' : 'eye_focus', 72, 42, 18, 'pulse');
  }
  return elements.slice(0, 6);
}

function fallbackCallout(text, index) {
  if (hasAny(text, /\b(time|clock|hour|deadline)\b|waqt|samay|ghadi|समय|घड़ी/u)) return { text: 'WAQT KI KEEMAT' };
  if (hasAny(text, /\b(trap|chain|locked|stuck)\b|jaal|phansa|कैद|जाल/u)) return { text: 'JAAL KA RAAZ' };
  if (hasAny(text, /\b(brain|mind|memory|think|focus)\b|dimaag|dimag|soch|yaad|दिमाग|सोच|याद/u)) return { text: 'DIMAAGI RAAZ' };
  if (hasAny(text, /\b(success|win|leader|power|king|goal)\b|jeet|safal|raja|taqat|जीत|सफल|राजा|शक्ति/u)) return { text: 'JEET KA RAASTA' };
  if (hasAny(text, /\b(choice|choose|decision|versus|vs|option)\b|chunav|faisla|lekin|चुनाव|फैसला|लेकिन/u)) return { text: 'SAHI CHUNAV' };
  if (hasAny(text, /\b(crowd|people|alone|isolated|different)\b|bheed|akela|alag|भीड़|अकेला|अलग/u)) return { text: 'BHEED SE ALAG' };
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length >= 2) return { text: `${words[index % words.length]} ${words[(index + 1) % words.length]}`.toLocaleUpperCase() };
  return null;
}

function createFallbackScene(segment, index, mood) {
  const text = segment.narrationSlice.toLocaleLowerCase();
  const isCrowd = hasAny(text, /\b(crowd|people|everyone|society|alone|isolated)\b|bheed|akela|log|समाज|भीड़|अकेला|लोग/u);
  const isAlone = hasAny(text, /\b(alone|isolated|different|solo)\b|akela|tanha|alag|अकेला|अलग/u);
  const isStressed = hasAny(text, /\b(stress|fear|pressure|panic|worry)\b|darr|tanaav|pareshan|डर|तनाव|परेशान/u);
  const isSuccess = hasAny(text, /\b(success|win|leader|power|king|rise|goal)\b|jeet|safal|raja|taqat|जीत|सफल|राजा|शक्ति/u);
  const isThinking = hasAny(text, /\b(brain|mind|think|memory|focus|psychology)\b|dimaag|dimag|soch|yaad|दिमाग|सोच|याद/u);
  const isChoice = hasAny(text, /\b(choice|choose|decision|versus|vs|option|but)\b|chunav|faisla|lekin|magar|चुनाव|फैसला|लेकिन|मगर/u);
  const isTime = hasAny(text, /\b(time|clock|hour|minute|deadline)\b|waqt|samay|ghadi|समय|घड़ी/u);
  const isTrap = hasAny(text, /\b(trap|chain|locked|stuck|blocked)\b|jaal|phansa|bandhan|कैद|जाल/u);
  const moodText = String(mood ?? '').toLocaleLowerCase();
  const paletteOffset = /warm|hope|gold/i.test(moodText)
    ? 3
    : /cool|calm|blue/i.test(moodText)
      ? 4
      : 0;
  const colors = FALLBACK_PALETTES[(index + paletteOffset) % FALLBACK_PALETTES.length];
  const geometry = isTime
    ? 'city_night'
    : isThinking
      ? 'neural_void'
      : isTrap || isStressed
        ? 'storm_clouds'
        : isSuccess
          ? 'mountain_peak'
          : isChoice
            ? 'minimal_studio'
            : 'palace_pillars';
  const actorCount = isCrowd ? 5 : 1;
  const actorX = actorCount === 1
    ? [isAlone ? 42 : 50]
    : [12, 31, 50, 69, 88];
  const actors = actorX.map((x, actorIndex) => ({
    x,
    y: 76 + (actorIndex % 2) * 2,
    scale: actorCount === 1 ? 1 : (actorIndex === 2 ? 0.82 : 0.62),
    pose: isStressed
      ? 'stressed_head'
      : isThinking
        ? 'thinking'
        : isChoice
          ? 'pointing'
          : isTime
            ? 'walking'
            : isSuccess
              ? 'reaching_up'
              : isCrowd && actorIndex !== 2
                ? 'crowded'
                : 'standing',
    highlight: actorCount === 1 || actorIndex === 2 || isAlone && actorIndex === 2,
    motion: {
      dx: actorCount === 1 ? 0.7 : 0.25,
      dy: isStressed ? 0.7 : 0.35,
      pulse: isSuccess ? 0.06 : 0.025,
    },
  }));
  const elements = fallbackElements(text, index, colors);
  const mainElement = elements[0];
  const connectors = mainElement
    ? [{
        type: isChoice ? 'divider' : isTrap ? 'chain' : 'arrow',
        x1: actors.find((actor) => actor.highlight)?.x ?? 50,
        y1: 63,
        x2: mainElement.x,
        y2: mainElement.y + 8,
        color: colors[2],
        animation: isTrap ? 'dash' : 'flow',
      }]
    : [];
  return {
    ...segment,
    backdrop: {
      colors,
      geometry,
      lightRays: isSuccess || isThinking ? 10 : 5,
      particles: isCrowd ? 12 : 8,
    },
    actors,
    elements,
    connectors,
    callout: fallbackCallout(text, index),
  };
}

export function createFallbackPlan(script, durationSeconds, mood, subtitleBeats = []) {
  return createNarrationSegments(script, durationSeconds, subtitleBeats)
    .map((segment, index) => createFallbackScene(segment, index, mood));
}

function drawBackdropGeometry(context, geometry, accent, timeSeconds) {
  context.save();
  context.strokeStyle = `${accent}55`;
  context.fillStyle = `${accent}18`;
  context.lineWidth = 5;
  if (geometry === 'palace_pillars') {
    for (const x of [70, WIDTH - 95]) {
      context.fillRect(x, HEIGHT * 0.3, 24, HEIGHT * 0.48);
      context.beginPath();
      context.moveTo(x - 24, HEIGHT * 0.31);
      context.quadraticCurveTo(x + 12, HEIGHT * 0.11, x + 48, HEIGHT * 0.31);
      context.stroke();
    }
  } else if (geometry === 'mountain_peak') {
    context.beginPath();
    context.moveTo(0, HEIGHT * 0.72);
    context.lineTo(WIDTH * 0.23, HEIGHT * 0.36);
    context.lineTo(WIDTH * 0.39, HEIGHT * 0.61);
    context.lineTo(WIDTH * 0.62, HEIGHT * 0.27);
    context.lineTo(WIDTH, HEIGHT * 0.7);
    context.closePath();
    context.fill();
    context.stroke();
  } else if (geometry === 'city_night') {
    for (let building = 0; building < 8; building += 1) {
      const buildingWidth = 42 + (building % 3) * 17;
      const x = building * 98 - 10;
      const top = HEIGHT * (0.42 + (building % 4) * 0.055);
      context.strokeRect(x, top, buildingWidth, HEIGHT * 0.37);
      for (let row = 0; row < 4; row += 1) {
        context.globalAlpha = 0.2 + ((building + row) % 3) * 0.12;
        context.fillRect(x + 10, top + 18 + row * 38, 8, 10);
      }
    }
    context.globalAlpha = 1;
  } else if (geometry === 'neural_void') {
    for (let node = 0; node < 8; node += 1) {
      const angle = node * Math.PI / 4 + timeSeconds * 0.06;
      const x = WIDTH / 2 + Math.cos(angle) * WIDTH * 0.34;
      const y = HEIGHT * 0.48 + Math.sin(angle) * HEIGHT * 0.22;
      context.beginPath();
      context.moveTo(WIDTH / 2, HEIGHT * 0.48);
      context.lineTo(x, y);
      context.arc(x, y, 5, 0, Math.PI * 2);
      context.stroke();
    }
  } else if (geometry === 'storm_clouds') {
    for (let cloud = 0; cloud < 4; cloud += 1) {
      const x = WIDTH * (0.12 + cloud * 0.27) + Math.sin(timeSeconds * 0.18 + cloud) * 8;
      const y = HEIGHT * (0.23 + (cloud % 2) * 0.08);
      context.beginPath();
      context.ellipse(x, y, 105, 30, 0, 0, Math.PI * 2);
      context.ellipse(x - 46, y + 13, 55, 27, 0, 0, Math.PI * 2);
      context.ellipse(x + 43, y + 13, 62, 33, 0, 0, Math.PI * 2);
      context.fill();
      context.stroke();
    }
  } else {
    context.beginPath();
    context.moveTo(0, HEIGHT * 0.76);
    context.quadraticCurveTo(WIDTH / 2, HEIGHT * 0.72, WIDTH, HEIGHT * 0.76);
    context.stroke();
    context.beginPath();
    context.arc(WIDTH / 2, HEIGHT * 0.43, 185, 0, Math.PI * 2);
    context.stroke();
  }
  context.restore();
}

function drawBackdrop(context, scene, sceneIndex, timeSeconds) {
  const gradient = context.createLinearGradient(0, 0, WIDTH * 0.35, HEIGHT);
  gradient.addColorStop(0, scene.backdrop.colors[0]);
  gradient.addColorStop(0.55, scene.backdrop.colors[1]);
  gradient.addColorStop(1, '#05070C');
  context.fillStyle = gradient;
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const glow = context.createRadialGradient(WIDTH * 0.5, HEIGHT * 0.4, 8, WIDTH * 0.5, HEIGHT * 0.4, HEIGHT * 0.7);
  glow.addColorStop(0, `${scene.backdrop.colors[2]}2B`);
  glow.addColorStop(1, '#05070C00');
  context.fillStyle = glow;
  context.fillRect(0, 0, WIDTH, HEIGHT);
  drawBackdropGeometry(context, scene.backdrop.geometry, scene.backdrop.colors[2], timeSeconds);

  const rayCount = scene.backdrop.lightRays;
  context.save();
  context.translate(WIDTH / 2, HEIGHT * 0.48);
  context.strokeStyle = `${scene.backdrop.colors[2]}20`;
  context.lineWidth = 2;
  for (let ray = 0; ray < rayCount; ray += 1) {
    const angle = (ray / Math.max(1, rayCount)) * Math.PI * 2 + timeSeconds * 0.025;
    context.beginPath();
    context.moveTo(Math.cos(angle) * 80, Math.sin(angle) * 80);
    context.lineTo(Math.cos(angle) * HEIGHT, Math.sin(angle) * HEIGHT);
    context.stroke();
  }
  context.restore();

  for (let particle = 0; particle < scene.backdrop.particles; particle += 1) {
    const x = (particle * 173 + sceneIndex * 67 + Math.sin(timeSeconds * 0.7 + particle) * 9) % WIDTH;
    const y = (particle * 317 + sceneIndex * 109 - timeSeconds * (9 + particle % 5) + HEIGHT * 4) % HEIGHT;
    context.globalAlpha = 0.25 + (particle % 4) * 0.08;
    context.fillStyle = particle % 2 ? scene.backdrop.colors[2] : '#B6D7E8';
    context.beginPath();
    context.arc(x, y, particle % 5 === 0 ? 2.2 : 1.3, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
}

function drawConnector(context, connector, timeSeconds) {
  const startX = connector.x1 * WIDTH / 100;
  const startY = connector.y1 * HEIGHT / 100;
  const endX = connector.x2 * WIDTH / 100;
  const endY = connector.y2 * HEIGHT / 100;
  const pulse = connector.animation === 'pulse' ? 0.65 + Math.sin(timeSeconds * 3) * 0.3 : 1;
  context.save();
  context.globalAlpha = pulse;
  context.strokeStyle = connector.color;
  context.fillStyle = connector.color;
  context.lineWidth = connector.type === 'beam' ? 8 : 4;
  context.lineCap = 'round';
  if (connector.animation === 'dash' || connector.type === 'chain') {
    context.setLineDash([12, 11]);
    context.lineDashOffset = -timeSeconds * 24;
  }
  context.beginPath();
  context.moveTo(startX, startY);
  const bend = connector.type === 'divider' ? 0 : Math.sin(timeSeconds * 1.4) * 14;
  context.quadraticCurveTo((startX + endX) / 2 + bend, (startY + endY) / 2 - bend, endX, endY);
  context.stroke();
  if (connector.type === 'arrow' || connector.type === 'beam') {
    const angle = Math.atan2(endY - startY, endX - startX);
    const headSize = connector.type === 'beam' ? 18 : 13;
    context.setLineDash([]);
    context.beginPath();
    context.moveTo(endX, endY);
    context.lineTo(endX - headSize * Math.cos(angle - 0.45), endY - headSize * Math.sin(angle - 0.45));
    context.lineTo(endX - headSize * Math.cos(angle + 0.45), endY - headSize * Math.sin(angle + 0.45));
    context.closePath();
    context.fill();
  }
  context.restore();
}

function drawActor(context, actor, actorIndex, sceneIndex, timeSeconds) {
  const phase = actorIndex * 1.7 + sceneIndex * 0.63;
  const motionX = Math.sin(timeSeconds * 1.5 + phase) * actor.motion.dx * WIDTH / 100;
  const motionY = Math.sin(timeSeconds * 1.2 + phase) * actor.motion.dy * HEIGHT / 100;
  const pulse = 1 + Math.sin(timeSeconds * 2 + phase) * actor.motion.pulse;
  const x = actor.x * WIDTH / 100 + motionX;
  const footY = actor.y * HEIGHT / 100 + motionY;
  const size = actor.scale * pulse;
  const headY = footY - 103 * size;
  const color = actor.highlight ? '#E6B967' : '#68717D';
  const armMotion = actor.pose === 'walking' ? Math.sin(timeSeconds * 4 + phase) * 12 : 0;
  const shoulderY = footY - 76 * size;
  const elbowY = footY - 43 * size;
  const handY = footY - 8 * size;
  const armPoints = {
    standing: [[-37, elbowY, -43, handY], [37, elbowY, 43, handY]],
    walking: [[-38, elbowY - armMotion, -52, handY + armMotion], [38, elbowY + armMotion, 52, handY - armMotion]],
    thinking: [[-38, elbowY, -48, handY], [38, footY - 102 * size, 22, headY + 9 * size]],
    pointing: [[-38, elbowY, -48, handY], [42, footY - 122 * size, 92, footY - 143 * size]],
    reaching_up: [[-39, footY - 133 * size, -65, footY - 176 * size], [39, footY - 133 * size, 65, footY - 176 * size]],
    stressed_head: [[-38, footY - 111 * size, -20, footY - 143 * size], [38, footY - 111 * size, 20, footY - 143 * size]],
    meditating: [[-37, elbowY, -68, footY - 41 * size], [37, elbowY, 68, footY - 41 * size]],
    crowded: [[-38, elbowY, -66, footY - 62 * size], [38, elbowY, 66, footY - 62 * size]],
  }[actor.pose];

  context.save();
  if (actor.highlight) {
    context.strokeStyle = `${color}3B`;
    context.lineWidth = Math.max(3, size * 9);
    context.beginPath();
    context.arc(x, footY - 62 * size, 50 * size, 0, Math.PI * 2);
    context.stroke();
  }
  context.fillStyle = color;
  context.beginPath();
  context.arc(x, headY, 17 * size, 0, Math.PI * 2);
  context.fill();
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = color;
  context.lineWidth = 19 * size;
  context.beginPath();
  context.moveTo(x, headY + 21 * size);
  context.lineTo(x, footY - 29 * size);
  for (const [elbowX, elbow, handX, hand] of armPoints) {
    context.moveTo(x, shoulderY);
    context.lineTo(x + elbowX * size, elbow);
    context.lineTo(x + handX * size, hand);
  }
  if (actor.pose === 'meditating') {
    context.moveTo(x, footY - 29 * size);
    context.lineTo(x - 38 * size, footY - 4 * size);
    context.lineTo(x + 38 * size, footY - 4 * size);
  } else {
    const step = actor.pose === 'walking' ? Math.sin(timeSeconds * 4 + phase) * 13 * size : 0;
    context.moveTo(x, footY - 29 * size);
    context.lineTo(x - 28 * size + step, footY);
    context.moveTo(x, footY - 29 * size);
    context.lineTo(x + 28 * size - step, footY);
  }
  context.stroke();
  context.restore();
}

function drawIcon(context, icon) {
  context.beginPath();
  switch (icon) {
    case 'brain_waves':
      context.arc(-0.2, 0, 0.48, Math.PI * 0.55, Math.PI * 1.48);
      context.arc(0.2, 0, 0.48, Math.PI * 1.55, Math.PI * 0.45);
      context.moveTo(0, -0.42);
      context.lineTo(0, 0.42);
      context.moveTo(-0.35, -0.12);
      context.quadraticCurveTo(-0.04, -0.28, 0.08, -0.1);
      context.quadraticCurveTo(0.28, 0.12, 0.4, -0.02);
      context.moveTo(-0.32, 0.16);
      context.quadraticCurveTo(-0.08, 0.02, 0.05, 0.22);
      context.quadraticCurveTo(0.22, 0.34, 0.38, 0.18);
      break;
    case 'broken_chain':
      context.roundRect(-0.48, -0.28, 0.48, 0.34, 0.16);
      context.moveTo(0.08, 0.22);
      context.roundRect(0.03, -0.06, 0.46, 0.34, 0.16);
      context.moveTo(-0.07, -0.03);
      context.lineTo(0.04, -0.14);
      context.moveTo(-0.05, 0.1);
      context.lineTo(0.06, 0.21);
      break;
    case 'hourglass':
      context.moveTo(-0.38, -0.44);
      context.lineTo(0.38, -0.44);
      context.lineTo(0.12, -0.08);
      context.lineTo(0.38, 0.44);
      context.lineTo(-0.38, 0.44);
      context.lineTo(-0.12, -0.08);
      context.closePath();
      context.moveTo(-0.2, 0.28);
      context.lineTo(0.2, 0.28);
      break;
    case 'chess_king':
      context.moveTo(-0.35, 0.4);
      context.lineTo(-0.28, 0.14);
      context.lineTo(-0.2, -0.18);
      context.lineTo(0.2, -0.18);
      context.lineTo(0.28, 0.14);
      context.lineTo(0.35, 0.4);
      context.closePath();
      context.moveTo(0, -0.48);
      context.lineTo(0, -0.22);
      context.moveTo(-0.14, -0.35);
      context.lineTo(0.14, -0.35);
      break;
    case 'balance_scale':
      context.moveTo(0, -0.42);
      context.lineTo(0, 0.36);
      context.moveTo(-0.42, -0.2);
      context.lineTo(0.42, -0.2);
      context.moveTo(-0.3, -0.2);
      context.lineTo(-0.42, 0.16);
      context.lineTo(-0.18, 0.16);
      context.closePath();
      context.moveTo(0.3, -0.2);
      context.lineTo(0.18, 0.16);
      context.lineTo(0.42, 0.16);
      context.closePath();
      context.moveTo(-0.2, 0.4);
      context.lineTo(0.2, 0.4);
      break;
    case 'golden_crown':
      context.moveTo(-0.42, -0.18);
      context.lineTo(-0.28, 0.3);
      context.lineTo(0.28, 0.3);
      context.lineTo(0.42, -0.18);
      context.lineTo(0.16, -0.02);
      context.lineTo(0, -0.42);
      context.lineTo(-0.16, -0.02);
      context.closePath();
      break;
    case 'ladder':
      context.moveTo(-0.3, -0.46);
      context.lineTo(-0.3, 0.46);
      context.moveTo(0.3, -0.46);
      context.lineTo(0.3, 0.46);
      for (let rung = 0; rung < 5; rung += 1) {
        const y = -0.38 + rung * 0.19;
        context.moveTo(-0.3, y);
        context.lineTo(0.3, y);
      }
      break;
    case 'lock_key':
      context.roundRect(-0.38, -0.06, 0.46, 0.4, 0.07);
      context.arc(-0.15, -0.08, 0.16, Math.PI, 0);
      context.moveTo(0.18, 0.12);
      context.lineTo(0.45, 0.12);
      context.lineTo(0.45, 0.26);
      context.moveTo(0.34, 0.12);
      context.lineTo(0.34, 0.23);
      break;
    case 'eye_focus':
      context.ellipse(0, 0, 0.46, 0.27, 0, 0, Math.PI * 2);
      context.arc(0, 0, 0.13, 0, Math.PI * 2);
      context.moveTo(-0.48, -0.38);
      context.lineTo(-0.48, -0.48);
      context.lineTo(-0.36, -0.48);
      context.moveTo(0.48, 0.38);
      context.lineTo(0.48, 0.48);
      context.lineTo(0.36, 0.48);
      break;
    case 'heart_pulse':
      context.moveTo(0, 0.42);
      context.bezierCurveTo(-0.6, 0.02, -0.42, -0.4, -0.15, -0.27);
      context.lineTo(0, -0.12);
      context.lineTo(0.15, -0.27);
      context.bezierCurveTo(0.42, -0.4, 0.6, 0.02, 0, 0.42);
      context.moveTo(-0.42, 0.02);
      context.lineTo(-0.18, 0.02);
      context.lineTo(-0.06, -0.12);
      context.lineTo(0.07, 0.15);
      context.lineTo(0.2, 0.02);
      context.lineTo(0.42, 0.02);
      break;
    case 'target_bullseye':
      for (const radius of [0.44, 0.28, 0.1]) context.arc(0, 0, radius, 0, Math.PI * 2);
      context.moveTo(-0.05, 0.05);
      context.lineTo(0.42, -0.42);
      context.lineTo(0.2, -0.4);
      break;
    case 'storm_lightning':
      context.arc(-0.12, -0.18, 0.23, Math.PI, 0);
      context.arc(0.17, -0.14, 0.18, Math.PI, 0);
      context.lineTo(0.39, 0.05);
      context.lineTo(-0.38, 0.05);
      context.closePath();
      context.moveTo(0.08, 0.02);
      context.lineTo(-0.12, 0.27);
      context.lineTo(0.04, 0.27);
      context.lineTo(-0.08, 0.48);
      break;
    case 'book_scroll':
      context.moveTo(-0.4, -0.35);
      context.quadraticCurveTo(-0.18, -0.42, 0, -0.27);
      context.quadraticCurveTo(0.18, -0.42, 0.4, -0.35);
      context.lineTo(0.4, 0.36);
      context.quadraticCurveTo(0.18, 0.28, 0, 0.42);
      context.quadraticCurveTo(-0.18, 0.28, -0.4, 0.36);
      context.closePath();
      context.moveTo(0, -0.27);
      context.lineTo(0, 0.4);
      context.moveTo(-0.3, -0.14);
      context.lineTo(-0.12, -0.1);
      context.moveTo(0.12, -0.1);
      context.lineTo(0.3, -0.14);
      break;
    default:
      break;
  }
}

function drawElement(context, element, sceneIndex, elementIndex, timeSeconds) {
  const phase = sceneIndex * 0.9 + elementIndex * 1.4;
  const pulse = element.animation === 'pulse' ? 1 + Math.sin(timeSeconds * 2.4 + phase) * 0.08 : 1;
  const bob = element.animation === 'float' ? Math.sin(timeSeconds * 1.8 + phase) * 8 : 0;
  const shake = element.animation === 'shake' ? Math.sin(timeSeconds * 8 + phase) * 4 : 0;
  const rotation = element.animation === 'orbit' || element.animation === 'spin'
    ? timeSeconds * (element.animation === 'spin' ? 0.5 : 0.16)
    : 0;
  const size = (element.size / 100) * WIDTH * pulse;
  context.save();
  context.translate(element.x * WIDTH / 100 + shake, element.y * HEIGHT / 100 + bob);
  context.rotate(rotation);
  context.scale(size / 2, size / 2);
  context.strokeStyle = element.color;
  context.fillStyle = element.color;
  context.lineWidth = 0.065;
  context.lineJoin = 'round';
  context.lineCap = 'round';
  drawIcon(context, element.icon);
  context.stroke();
  context.restore();
}

function drawCallout(context, scene, timeSeconds) {
  if (!scene.callout?.text) return;
  const hero = scene.actors.find((actor) => actor.highlight) ?? scene.actors[0];
  const x = hero.x * WIDTH / 100;
  const y = Math.max(80, hero.y * HEIGHT / 100 - 160 + Math.sin(timeSeconds * 2) * 5);
  context.save();
  context.font = '700 22px Arial';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  const text = scene.callout.text.toLocaleUpperCase();
  const boxWidth = Math.min(290, context.measureText(text).width + 30);
  const left = Math.max(12, Math.min(WIDTH - boxWidth - 12, x - boxWidth / 2));
  context.fillStyle = '#090D14C9';
  context.strokeStyle = scene.backdrop.colors[2];
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(left, y - 22, boxWidth, 44, 14);
  context.fill();
  context.stroke();
  context.fillStyle = '#FFF4D6';
  context.fillText(text, left + boxWidth / 2, y, boxWidth - 20);
  context.restore();
}

function wrapCanvasText(context, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of text.trim().split(/\s+/u).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && context.measureText(candidate).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawHookCard(context, text) {
  if (!text) return;
  context.save();
  context.font = '700 55px Arial';
  const lines = wrapCanvasText(context, text, 590);
  const lineHeight = 62;
  const centerY = 445;
  context.fillStyle = 'rgba(0, 0, 0, 0.7)';
  context.fillRect(36, 345, 648, 200);
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = 3;
  context.strokeStyle = '#000000';
  context.fillStyle = '#FFE600';
  context.shadowColor = 'rgba(0, 0, 0, 0.85)';
  context.shadowOffsetX = 3;
  context.shadowOffsetY = 4;
  const firstLineY = centerY - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, index) => {
    const y = firstLineY + index * lineHeight;
    context.strokeText(line, WIDTH / 2, y, 600);
    context.fillText(line, WIDTH / 2, y, 600);
  });
  context.restore();
}

function drawCaption(context, text) {
  if (!text) return;
  context.save();
  context.font = '700 58px Arial';
  const lines = wrapCanvasText(context, text, WIDTH - 80);
  const lineHeight = 64;
  const centerY = HEIGHT - 250;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = 6;
  context.strokeStyle = '#000000';
  context.fillStyle = '#FFFFFF';
  const firstLineY = centerY - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, index) => {
    const y = firstLineY + index * lineHeight;
    context.strokeText(line, WIDTH / 2, y, WIDTH - 80);
    context.fillText(line, WIDTH / 2, y, WIDTH - 80);
  });
  context.restore();
}

export function renderVectorSceneFrame(
  scene,
  sceneIndex,
  timeSeconds,
  durationSeconds,
  quality = FRAME_JPEG_QUALITY,
  overlays = {},
) {
  if (!scene || !scene.backdrop || !Array.isArray(scene.actors) || scene.actors.length === 0) {
    throw new Error('A vector scene requires a backdrop and at least one actor.');
  }
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0) {
    throw new Error('Vector scene index must be a non-negative integer.');
  }
  if (
    !Number.isFinite(timeSeconds) ||
    timeSeconds < 0 ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    !Number.isInteger(quality) ||
    quality < 10 ||
    quality > 100
  ) {
    throw new Error('Vector scene time, duration, and JPEG quality must be valid positive values.');
  }
  const canvas = createCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d');
  drawBackdrop(context, scene, sceneIndex, timeSeconds);
  for (const connector of scene.connectors ?? []) drawConnector(context, connector, timeSeconds);
  for (const [index, element] of (scene.elements ?? []).entries()) {
    drawElement(context, element, sceneIndex, index, timeSeconds);
  }
  for (const [index, actor] of scene.actors.entries()) {
    drawActor(context, actor, index, sceneIndex, timeSeconds);
  }
  drawCallout(context, scene, timeSeconds);
  if (overlays.hookText) drawHookCard(context, overlays.hookText);
  if (overlays.caption) drawCaption(context, overlays.caption);
  return canvas.toBuffer('image/jpeg', quality);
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
    const framePath = path.join(
      workDirectory,
      `vector-scene-${sceneIndex}-${String(frameIndex).padStart(6, '0')}.jpg`,
    );
    await writeFile(
      framePath,
      renderVectorSceneFrame(scene, sceneIndex, frameIndex / frameRate, durationSeconds),
    );
  }
  return { mediaPath: pattern, mediaType: 'frames', frameRate };
}

async function createVectorStoryFrames(scenes, durationSeconds, workDirectory, { captions, hookText }) {
  const frameCount = Math.ceil(durationSeconds * CINEMATIC_FRAME_RATE);
  if (frameCount < 1 || frameCount > MAX_STORY_FRAMES) {
    throw new Error(`Vector story is limited to ${MAX_STORY_FRAMES} total keyframes.`);
  }
  const mediaPath = path.join(workDirectory, 'vector-story-%06d.jpg');
  let totalBytes = 0;
  let sceneIndex = 0;
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
    const storyTime = frameIndex / CINEMATIC_FRAME_RATE;
    while (sceneIndex < scenes.length - 1 && storyTime >= scenes[sceneIndex].end) {
      sceneIndex += 1;
    }
    const scene = scenes[sceneIndex];
    const framePath = path.join(workDirectory, `vector-story-${String(frameIndex).padStart(6, '0')}.jpg`);
    const caption = captions.find((cue) => storyTime >= cue.start && storyTime < cue.end)?.text;
    const overlays = {
      caption,
      hookText: storyTime < 2 ? hookText : '',
    };
    let frame = renderVectorSceneFrame(
      scene,
      sceneIndex,
      Math.max(0, storyTime - scene.start),
      scene.end - scene.start,
      FRAME_JPEG_QUALITY,
      overlays,
    );
    if (totalBytes + frame.length > MAX_TEMP_FRAME_BYTES) {
      frame = renderVectorSceneFrame(
        scene,
        sceneIndex,
        Math.max(0, storyTime - scene.start),
        scene.end - scene.start,
        18,
        overlays,
      );
    }
    if (totalBytes + frame.length > MAX_TEMP_FRAME_BYTES) {
      throw new Error('Vector story exceeded the 5 MB temporary frame budget.');
    }
    totalBytes += frame.length;
    await writeFile(framePath, frame);
    if (frameIndex % CINEMATIC_FRAME_RATE === CINEMATIC_FRAME_RATE - 1) {
      global.gc?.();
    }
  }
  return {
    mediaPath,
    mediaType: 'frames',
    frameRate: CINEMATIC_FRAME_RATE,
    frameCount,
    frameBytes: totalBytes,
  };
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
  sceneCode,
  workDirectory,
  hookText,
}) {
  await mkdir(workDirectory, { recursive: true });
  const narrationSegments = createNarrationSegments(script, durationSeconds, subtitleBeats);
  const normalizedScenes = normalizeSceneCode(sceneCode, durationSeconds, narrationSegments);
  const storyScenes = normalizedScenes ?? createFallbackPlan(script, durationSeconds, visualMood, subtitleBeats);
  if (!normalizedScenes && sceneCode) {
    console.warn('[visuals] Gemini returned invalid scene code; using keyword-driven story visuals.');
  }
  const captions = splitCaptionBeats(subtitleBeats);
  const rendered = await createVectorStoryFrames(storyScenes, durationSeconds, workDirectory, {
    captions,
    hookText,
  });
  return {
    scenes: [{
      ...rendered,
      start: 0,
      end: durationSeconds,
      cameraMotion: false,
      overlaysBaked: true,
    }],
    storyScenes,
    captions: { cues: captions },
  };
}

export { splitCaptionBeats };
