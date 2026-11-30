import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ffmpeg from 'fluent-ffmpeg';
import {
  CINEMATIC_FRAME_HEIGHT,
  CINEMATIC_FRAME_RATE,
  CINEMATIC_FRAME_WIDTH,
  createAssSubtitleContent,
  createCinematicVisuals,
  createFallbackPlan,
  normalizeHookText,
} from './cinematicVisualService.js';
import { generateCinematicSceneCode } from './geminiService.js';
import { fitSubtitleBeatsToDuration } from './subtitleTiming.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SFX_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'sfx');
const AUDIO_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'audio');
const FONT_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'fonts');
const TEMP_DIRECTORY = path.join(PROJECT_ROOT, 'temp');
const MIN_DURATION_SECONDS = 18;
const MAX_DURATION_SECONDS = 24;
const FFMPEG_TIMEOUT_MS = 180 * 1000;
const VIDEO_ENCODE_TIMEOUT_MS = 15 * 1000;
const TOTAL_ENCODE_TIMEOUT_MS = 14_500;
const VIDEO_WIDTH = 720;
const VIDEO_HEIGHT = 1280;
const VIDEO_FPS = CINEMATIC_FRAME_RATE;
const executeFile = promisify(execFile);

export function normalizeVoiceoverDuration(durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Voiceover duration must be a positive finite number.');
  }
  const targetDurationSeconds = Math.min(
    MAX_DURATION_SECONDS,
    Math.max(MIN_DURATION_SECONDS, durationSeconds),
  );
  return {
    durationSeconds: targetDurationSeconds,
    tempo: durationSeconds / targetDurationSeconds,
  };
}

if (process.env.FFMPEG_PATH) {
  ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH);
}
if (process.env.FFPROBE_PATH) {
  ffmpeg.setFfprobePath(process.env.FFPROBE_PATH);
}

async function listFiles(directory, extensions) {
  await mkdir(directory, { recursive: true });
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(directory, entry.name));
}

async function findBoldFont() {
  const assetFonts = await listFiles(FONT_DIRECTORY, new Set(['.ttf', '.otf', '.ttc']));
  const boldAsset = assetFonts.find((filePath) => /(?:bold|heavy|black|semibold)/i.test(path.basename(filePath)));
  if (boldAsset) {
    return boldAsset;
  }

  const systemFonts = process.platform === 'win32'
    ? [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'arialbd.ttf')]
    : [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
        '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
      ];
  for (const fontPath of systemFonts) {
    try {
      if ((await stat(fontPath)).isFile()) {
        return fontPath;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return null;
}

async function createFallbackMusic(outputPath) {
  const ffmpegPath = process.env.FFMPEG_PATH || (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const musicFilter = [
    '[0:a]volume=0.22[tone1]',
    '[1:a]volume=0.12[tone2]',
    '[2:a]volume=0.05[tone3]',
    '[tone1][tone2][tone3]amix=inputs=3:duration=longest:normalize=0,lowpass=f=220,volume=12,afade=t=in:st=0:d=1,afade=t=out:st=24:d=1[aout]',
  ].join(';');
  const args = [
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=55:sample_rate=44100:duration=25',
    '-f', 'lavfi', '-i', 'sine=frequency=82.41:sample_rate=44100:duration=25',
    '-f', 'lavfi', '-i', 'sine=frequency=110:sample_rate=44100:duration=25',
    '-filter_complex', musicFilter,
  ];
  try {
    await executeFile(ffmpegPath, [
      ...args,
      '-threads', '1',
      '-filter_threads', '1',
      '-filter_complex_threads', '1',
      '-map', '[aout]',
      '-c:a', 'libmp3lame',
      '-ac', '1',
      '-ar', '44100',
      '-b:a', '96k',
      outputPath,
    ], {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: FFMPEG_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    throw new Error(`Could not create fallback background music: ${error.message}`, { cause: error });
  }
}

function escapeFilterPath(filePath) {
  return path.resolve(filePath)
    .replaceAll('\\', '/')
    .replaceAll(':', '\\:')
    .replaceAll("'", "\\'")
    .replaceAll(',', '\\,');
}

function splitHookLines(hook) {
  const words = normalizeHookText(hook).toLocaleUpperCase().split(/\s+/u);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && Array.from(candidate).length > 24) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

function probeDuration(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (error, metadata) => {
      if (error) {
        reject(new Error(`Could not inspect rendered video duration: ${error.message}`, { cause: error }));
        return;
      }
      const duration = Number(metadata.format?.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        reject(new Error('FFprobe did not report a valid rendered video duration.'));
        return;
      }
      resolve(duration);
    });
  });
}

function getFfmpegFilters() {
  const ffmpegPath = process.env.FFMPEG_PATH || (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-filters'], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: FFMPEG_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

export async function assertFfmpegAvailable() {
  try {
    const filters = await getFfmpegFilters();
    if (!/^\s*[.\w]{2,3}\s+drawtext\s+V->V\b/m.test(filters)) {
      throw new Error('The installed FFmpeg build must include the drawtext filter.');
    }
    if (!/^\s*[.\w]{2,3}\s+ass\s+V->V\b/m.test(filters)) {
      throw new Error('The installed FFmpeg build must include the ass subtitle filter.');
    }
  } catch (error) {
    throw new Error(
      `FFmpeg must include drawtext and ASS subtitles to render videos. Set FFMPEG_PATH and FFPROBE_PATH to a compatible build. ${error.message}`,
      { cause: error },
    );
  }
}

export function buildSceneVideoFilter(scene, index, sceneDuration, subtitlePath, hookTextPath, hookFont = "font='Sans'") {
  const filters = [];
  const sceneDurationText = Number(sceneDuration).toFixed(3);
  const phase = (index * 0.9).toFixed(2);
  const panX = `(in_w-out_w)*(0.5+0.45*sin(t*0.35+${phase}))`;
  const panY = `(in_h-out_h)*(0.5+0.45*cos(t*0.28+${phase}))`;
  const videoSourceFilters = scene.mediaType === 'video'
    ? `scale=${CINEMATIC_FRAME_WIDTH}:${CINEMATIC_FRAME_HEIGHT}:force_original_aspect_ratio=increase,crop=${CINEMATIC_FRAME_WIDTH}:${CINEMATIC_FRAME_HEIGHT},fps=${VIDEO_FPS},`
    : scene.mediaType === 'frames'
      ? `fps=${VIDEO_FPS},`
      : '';
  const sceneCrop = scene.cameraMotion === true
    ? `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:'${panX}':'${panY}'`
    : `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}`;
  filters.push(
    `[0:v]${videoSourceFilters}${sceneCrop},setsar=1,trim=duration=${sceneDurationText},setpts=PTS-STARTPTS[base]`,
  );
  let currentVideo = 'base';
  if (scene.polishPath) {
    filters.push(`[${currentVideo}][1:v]overlay=x='2*sin(t*0.7)':y='3*cos(t*0.55)':shortest=1:eof_action=pass[polished]`);
    currentVideo = 'polished';
  }
  filters.push(
    `[${currentVideo}]ass=filename='${escapeFilterPath(subtitlePath)}':original_size=${VIDEO_WIDTH}x${VIDEO_HEIGHT}[captioned]`,
  );
  currentVideo = 'captioned';
  if (hookTextPath) {
    const hookCardFilter = `drawbox=x=36:y=345:w=648:h=200:color=black@0.7:t=fill:enable='between(t,0,2)',drawtext=${hookFont}:textfile='${escapeFilterPath(hookTextPath)}':fontcolor=0xFFE600:fontsize=54:borderw=3:bordercolor=black:shadowcolor=black@0.85:shadowx=3:shadowy=4:x=(w-text_w)/2:y=h*0.27+(200-text_h)/2:line_spacing=8:enable='between(t,0,2)'`;
    filters.push(`[${currentVideo}]${hookCardFilter}[hooked]`);
    currentVideo = 'hooked';
  }
  filters.push(`[${currentVideo}]format=yuv420p[vout]`);
  return filters;
}

export function buildSceneClipOutputOptions(sceneDuration) {
  if (!Number.isFinite(sceneDuration) || sceneDuration <= 0) {
    throw new Error('Scene clip duration must be a positive finite number.');
  }
  return [
    '-y',
    '-threads', '1',
    '-filter_threads', '1',
    '-filter_complex_threads', '1',
    '-t', sceneDuration.toFixed(3),
    '-r', String(VIDEO_FPS),
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '28',
    '-maxrate', '4M',
    '-bufsize', '2M',
    '-pix_fmt', 'yuv420p',
    '-an',
  ];
}

export function buildSceneClipCommand({
  scene,
  index,
  sceneDuration,
  subtitlePath,
  hookTextPath,
  hookFont,
}) {
  const command = ffmpeg().input(scene.mediaPath);
  if (scene.mediaType === 'image') {
    command.inputOptions(['-loop', '1', '-framerate', String(VIDEO_FPS)]);
  } else if (scene.mediaType === 'frames') {
    command.inputOptions([
      '-framerate',
      String(scene.frameRate ?? CINEMATIC_FRAME_RATE),
      '-start_number',
      '0',
    ]);
  } else {
    command.inputOptions(['-stream_loop', '-1']);
  }
  if (scene.polishPath) {
    command.input(scene.polishPath).inputOptions(['-loop', '1', '-framerate', String(VIDEO_FPS)]);
  }
  if (!scene.overlaysBaked) {
    command.complexFilter(buildSceneVideoFilter(
      scene,
      index,
      sceneDuration,
      subtitlePath,
      hookTextPath,
      hookFont,
    ), ['vout']);
  }
  command.outputOptions(buildSceneClipOutputOptions(sceneDuration));
  return command;
}

function runFfmpegCommand(command, outputPath, stage, timeoutMs = FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout;
    const finishWithError = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const finishSuccessfully = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    };
    timeout = setTimeout(() => {
      try {
        command.kill('SIGKILL');
      } catch (error) {
        console.error(`[render] Could not terminate FFmpeg during ${stage}:`, error);
      }
      finishWithError(new Error(`FFmpeg ${stage} timed out after ${timeoutMs / 1000} seconds and was terminated.`));
    }, timeoutMs);
    command
      .on('start', (commandLine) => console.info(`[render] FFmpeg ${stage}: ${commandLine}`))
      .on('error', (error, stdout, stderr) => {
        const diagnostic = typeof stderr === 'string'
          ? stderr.split(/\r?\n/).filter(Boolean).slice(-25).join('\n')
          : '';
        finishWithError(new Error(`FFmpeg ${stage} failed: ${error.message}${diagnostic ? `\n${diagnostic}` : ''}`, { cause: error }));
      })
      .on('end', finishSuccessfully)
      .save(outputPath);
  });
}

async function encodeSceneClip({
  scene,
  index,
  sceneCount,
  subtitlePath,
  hookTextPath,
  hookFont,
  workDirectory,
  timeoutMs = VIDEO_ENCODE_TIMEOUT_MS,
}) {
  const sceneDuration = scene.end - scene.start;
  const outputPath = path.join(workDirectory, `scene-clip-${index}-${randomUUID()}.mp4`);
  const command = buildSceneClipCommand({
    scene,
    index,
    sceneDuration,
    subtitlePath,
    hookTextPath,
    hookFont,
  });
  const start = Date.now();
  await runFfmpegCommand(
    command,
    outputPath,
    `scene ${index + 1}/${sceneCount}`,
    timeoutMs,
  );
  console.info(`[render] Scene ${index + 1}/${sceneCount} encoded in ${((Date.now() - start) / 1000).toFixed(1)}s`);
  return outputPath;
}

async function concatenateSceneClips(sceneClipPaths, workDirectory, timeoutMs = FFMPEG_TIMEOUT_MS) {
  const listPath = path.join(workDirectory, `scene-list-${randomUUID()}.txt`);
  const outputPath = path.join(workDirectory, `scenes-${randomUUID()}.mp4`);
  const entries = sceneClipPaths.map((filePath) =>
    `file '${path.resolve(filePath).replaceAll('\\', '/').replaceAll("'", "'\\''")}'`);
  await writeFile(listPath, `${entries.join('\n')}\n`, 'utf8');
  const command = ffmpeg().input(listPath).inputOptions(['-f', 'concat', '-safe', '0']);
  command.outputOptions(['-y', '-threads', '1', '-c:v', 'copy', '-an', '-movflags', '+faststart']);
  await runFfmpegCommand(command, outputPath, 'scene concatenation', timeoutMs);
  return outputPath;
}

async function mixFinalAudio({
  videoPath,
  voiceoverPath,
  backgroundMusic,
  soundEffect,
  voiceoverTempo,
  durationSeconds,
  outputPath,
  timeoutMs = FFMPEG_TIMEOUT_MS,
}) {
  const command = ffmpeg().input(videoPath).input(voiceoverPath);
  command.input(backgroundMusic).inputOptions(['-stream_loop', '-1']);
  if (soundEffect) command.input(soundEffect);
  const tempoFilter = Math.abs(voiceoverTempo - 1) > 0.001
    ? `,atempo=${voiceoverTempo.toFixed(6)}`
    : '';
  const audioFilters = [
    `[1:a]aresample=44100,aformat=channel_layouts=mono${tempoFilter},volume=1[voice]`,
    '[2:a]aresample=44100,aformat=channel_layouts=mono,volume=0.12[bgm]',
  ];
  if (soundEffect) {
    audioFilters.push(
      '[3:a]aresample=44100,aformat=channel_layouts=mono,atrim=duration=1.5,asetpts=PTS-STARTPTS,volume=0.85[sfx]',
      '[voice][bgm][sfx]amix=inputs=3:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    );
  } else {
    audioFilters.push(
      '[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    );
  }
  command.complexFilter(audioFilters);
  command.outputOptions([
    '-y',
    '-threads', '1',
    '-filter_threads', '1',
    '-filter_complex_threads', '1',
    '-map', '0:v:0',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ac', '1',
    '-ar', '44100',
    '-t', String(durationSeconds),
    '-shortest',
    '-movflags', '+faststart',
  ]);
  await runFfmpegCommand(command, outputPath, 'audio mix and final mux', timeoutMs);
}

export function buildVectorRenderCommand({
  scenes,
  voiceoverPath,
  backgroundMusic,
  soundEffect,
  voiceoverTempo,
  durationSeconds,
}) {
  if (
    !Array.isArray(scenes) ||
    scenes.length === 0 ||
    !scenes.every((scene) => (
      scene?.mediaType === 'frames' &&
      scene.overlaysBaked === true &&
      typeof scene.mediaPath === 'string' &&
      Number.isFinite(scene.start) &&
      Number.isFinite(scene.end) &&
      scene.end > scene.start
    ))
  ) {
    throw new Error('Combined vector encoding requires baked frame scenes with valid time ranges.');
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Combined vector encoding requires a positive finite duration.');
  }
  if (!Number.isFinite(voiceoverTempo) || voiceoverTempo <= 0) {
    throw new Error('Voiceover tempo must be a positive finite number.');
  }

  const command = ffmpeg();
  for (const scene of scenes) {
    command.input(scene.mediaPath).inputOptions([
      '-framerate',
      String(scene.frameRate ?? VIDEO_FPS),
      '-start_number',
      '0',
    ]);
  }
  const voiceIndex = scenes.length;
  const musicIndex = voiceIndex + 1;
  const soundEffectIndex = musicIndex + 1;
  command.input(voiceoverPath);
  command.input(backgroundMusic).inputOptions(['-stream_loop', '-1']);
  if (soundEffect) command.input(soundEffect);

  const videoLabels = scenes.map((scene, index) => {
    const sceneDuration = (scene.end - scene.start).toFixed(3);
    return `[${index}:v]trim=duration=${sceneDuration},fps=${VIDEO_FPS},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[scene${index}]`;
  });
  const concatInputs = scenes.map((_, index) => `[scene${index}]`).join('');
  const audioTempoFilter = Math.abs(voiceoverTempo - 1) > 0.001
    ? `,atempo=${voiceoverTempo.toFixed(6)}`
    : '';
  const audioFilters = [
    `[${voiceIndex}:a]aresample=44100,aformat=channel_layouts=mono${audioTempoFilter},volume=1[voice]`,
    `[${musicIndex}:a]aresample=44100,aformat=channel_layouts=mono,volume=0.12[bgm]`,
  ];
  if (soundEffect) {
    audioFilters.push(
      `[${soundEffectIndex}:a]aresample=44100,aformat=channel_layouts=mono,atrim=duration=1.5,asetpts=PTS-STARTPTS,volume=0.85[sfx]`,
      '[voice][bgm][sfx]amix=inputs=3:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    );
  } else {
    audioFilters.push(
      '[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    );
  }
  command.complexFilter([
    ...videoLabels,
    `${concatInputs}concat=n=${scenes.length}:v=1:a=0[vout]`,
    ...audioFilters,
  ]);
  command.outputOptions([
    '-y',
    '-threads', '1',
    '-filter_threads', '1',
    '-filter_complex_threads', '1',
    '-map', '[vout]',
    '-map', '[aout]',
    '-t', String(durationSeconds),
    '-r', String(VIDEO_FPS),
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '28',
    '-maxrate', '4M',
    '-bufsize', '2M',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ac', '1',
    '-ar', '44100',
    '-shortest',
    '-movflags', '+faststart',
  ]);
  return command;
}

export async function generateSceneCodeWithFallback({
  script,
  durationSeconds,
  subtitleBeats,
  sceneSeed,
  visualMood,
  requestSceneCode = generateCinematicSceneCode,
}) {
  try {
    return await requestSceneCode({
      script,
      durationSeconds,
      subtitleBeats,
      sceneSeed,
      visualMood,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[visuals] Gemini scene code generation failed; using keyword-driven story visuals: ${message}`,
    );
    return createFallbackPlan(script, durationSeconds, visualMood, subtitleBeats, sceneSeed);
  }
}

export async function renderShort({
  voiceoverPath,
  hook,
  script,
  visualMood,
  subtitleBeats,
  outputPath,
  sceneCode,
  sceneSeed = randomUUID(),
}) {
  if (!Array.isArray(subtitleBeats) || subtitleBeats.length === 0) {
    throw new Error('At least one timestamped subtitle beat is required to render a Short.');
  }
  if (typeof script !== 'string' || !script.trim()) {
    throw new Error('A voiceover script is required to plan cinematic visuals.');
  }
  const voiceover = await stat(voiceoverPath).catch((error) => {
    throw new Error(`Voiceover file is unavailable: ${error.message}`, { cause: error });
  });
  if (!voiceover.isFile() || voiceover.size === 0) {
    throw new Error('Voiceover file is empty or invalid.');
  }

  await assertFfmpegAvailable();
  const sourceVoiceDurationSeconds = await probeDuration(voiceoverPath);
  const voiceoverTiming = normalizeVoiceoverDuration(sourceVoiceDurationSeconds);
  const voiceDurationSeconds = voiceoverTiming.durationSeconds;
  if (Math.abs(voiceoverTiming.tempo - 1) > 0.001) {
    console.warn(
      `[render] Adjusting voiceover tempo from ${sourceVoiceDurationSeconds.toFixed(1)}s to ${voiceDurationSeconds.toFixed(1)}s to fit Shorts duration limits.`,
    );
  }
  const fittedSubtitleBeats = fitSubtitleBeatsToDuration(subtitleBeats, voiceDurationSeconds);
  if (fittedSubtitleBeats !== subtitleBeats) {
    console.warn('[render] Scaled subtitle timings to match the generated voiceover duration.');
  }
  await mkdir(TEMP_DIRECTORY, { recursive: true });
  await mkdir(FONT_DIRECTORY, { recursive: true });
  await mkdir(path.dirname(outputPath), { recursive: true });
  const visualWorkDirectory = await mkdtemp(path.join(TEMP_DIRECTORY, 'cinematic-'));
  let hookTextPath;
  const generatedAudioPaths = [];

  try {
    const audioExtensions = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);
    const [soundEffects, audioTracks] = await Promise.all([
      listFiles(SFX_DIRECTORY, audioExtensions),
      listFiles(AUDIO_DIRECTORY, audioExtensions),
    ]);
    const generatedSceneCode = sceneCode ?? await generateSceneCodeWithFallback({
      script,
      durationSeconds: voiceDurationSeconds,
      subtitleBeats: fittedSubtitleBeats,
      visualMood,
      sceneSeed,
    });
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: voiceDurationSeconds,
      subtitleBeats: fittedSubtitleBeats,
      visualMood,
      sceneCode: generatedSceneCode,
      sceneSeed,
      workDirectory: visualWorkDirectory,
      hookText: splitHookLines(hook?.trim() || fittedSubtitleBeats[0].text),
    });
    let hookFont;
    if (visuals.scenes.some((scene) => !scene.overlaysBaked)) {
      hookTextPath = path.join(TEMP_DIRECTORY, `hook-${randomUUID()}.txt`);
      await writeFile(hookTextPath, splitHookLines(hook?.trim() || fittedSubtitleBeats[0].text), 'utf8');
      const boldFontPath = await findBoldFont();
      hookFont = boldFontPath
        ? `fontfile='${escapeFilterPath(boldFontPath)}'`
        : "font='Sans'";
    }
    const allAudioFiles = [...soundEffects, ...audioTracks];
    const musicFilePattern = /(?:ambient|bgm|music|suspense|tension)/i;
    const backgroundMusicFiles = allAudioFiles.filter((file) =>
      musicFilePattern.test(path.basename(file)),
    );
    let backgroundMusic = backgroundMusicFiles.length
      ? backgroundMusicFiles[Math.floor(Math.random() * backgroundMusicFiles.length)]
      : null;
    if (!backgroundMusic) {
      backgroundMusic = path.join(TEMP_DIRECTORY, `fallback-bgm-${randomUUID()}.mp3`);
      generatedAudioPaths.push(backgroundMusic);
      await createFallbackMusic(backgroundMusic);
    }
    const hookEffects = soundEffects.filter((file) => {
      const name = path.basename(file);
      return /(?:whoosh|bass|thud|impact|hook)/i.test(name) || /(?:^|[-_.\s])hit(?:$|[-_.\s])/i.test(name);
    });
    const soundEffect = hookEffects.length
      ? hookEffects[Math.floor(Math.random() * hookEffects.length)]
      : soundEffects.length
        ? soundEffects[Math.floor(Math.random() * soundEffects.length)]
        : null;
    if (!soundEffect) {
      console.info('[render] No SFX asset found; rendering voiceover with ducked background music only.');
    }
    const renderStartedAt = Date.now();
    const encodeDeadline = renderStartedAt + TOTAL_ENCODE_TIMEOUT_MS;
    const getRemainingEncodeTime = () => {
      const remaining = encodeDeadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`FFmpeg encode pipeline exceeded ${TOTAL_ENCODE_TIMEOUT_MS / 1000} seconds.`);
      }
      return Math.min(VIDEO_ENCODE_TIMEOUT_MS, remaining);
    };
    const vectorScenes = visuals.scenes.length > 0 && visuals.scenes.every((scene) => (
      scene.mediaType === 'frames' && scene.overlaysBaked
    ));
    global.gc?.();
    if (vectorScenes) {
      const command = buildVectorRenderCommand({
        scenes: visuals.scenes,
        voiceoverPath,
        backgroundMusic,
        soundEffect,
        voiceoverTempo: voiceoverTiming.tempo,
        durationSeconds: voiceDurationSeconds,
      });
      await runFfmpegCommand(
        command,
        outputPath,
        'combined vector video and audio encode',
        getRemainingEncodeTime(),
      );
    } else {
      const sceneClipPaths = [];
      for (const [index, scene] of visuals.scenes.entries()) {
        let subtitlePath;
        if (!scene.overlaysBaked) {
          subtitlePath = path.join(visualWorkDirectory, `captions-${index}-${randomUUID()}.ass`);
          await writeFile(
            subtitlePath,
            createAssSubtitleContent(visuals.captions.cues, scene.start, scene.end),
            'utf8',
          );
        }
        sceneClipPaths.push(await encodeSceneClip({
          scene,
          index,
          sceneCount: visuals.scenes.length,
          subtitlePath,
          hookTextPath: index === 0 ? hookTextPath : null,
          hookFont,
          workDirectory: visualWorkDirectory,
          timeoutMs: getRemainingEncodeTime(),
        }));
        global.gc?.();
      }

      const joinedSceneVideo = sceneClipPaths.length === 1
        ? sceneClipPaths[0]
        : await concatenateSceneClips(
            sceneClipPaths,
            visualWorkDirectory,
            getRemainingEncodeTime(),
          );
      await mixFinalAudio({
        videoPath: joinedSceneVideo,
        voiceoverPath,
        backgroundMusic,
        soundEffect,
        voiceoverTempo: voiceoverTiming.tempo,
        durationSeconds: voiceDurationSeconds,
        outputPath,
        timeoutMs: getRemainingEncodeTime(),
      });
    }
    if (Date.now() >= encodeDeadline) {
      throw new Error(`FFmpeg encode pipeline exceeded ${TOTAL_ENCODE_TIMEOUT_MS / 1000} seconds.`);
    }
    console.info(`[render] Scene pipeline finished in ${((Date.now() - renderStartedAt) / 1000).toFixed(1)}s`);

    const result = await stat(outputPath);
    if (!result.isFile() || result.size === 0) {
      throw new Error('FFmpeg completed without creating a valid video file.');
    }
    const durationSeconds = await probeDuration(outputPath);
    if (Math.abs(durationSeconds - voiceDurationSeconds) > 0.3) {
      throw new Error(
        `Rendered video duration (${durationSeconds.toFixed(2)}s) differs from voiceover duration (${voiceDurationSeconds.toFixed(2)}s) by more than 0.3 seconds.`,
      );
    }
    return { outputPath, durationSeconds };
  } finally {
    await Promise.all([
      rm(visualWorkDirectory, { recursive: true, force: true }),
      ...(hookTextPath ? [rm(hookTextPath, { force: true })] : []),
      ...generatedAudioPaths.map((filePath) => rm(filePath, { force: true })),
    ]);
  }
}
