import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ffmpeg from 'fluent-ffmpeg';
import {
  CINEMATIC_FRAME_HEIGHT,
  CINEMATIC_FRAME_WIDTH,
  createCinematicVisuals,
} from './cinematicVisualService.js';
import { fitSubtitleBeatsToDuration } from './subtitleTiming.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SFX_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'sfx');
const AUDIO_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'audio');
const FONT_DIRECTORY = path.join(PROJECT_ROOT, 'assets', 'fonts');
const TEMP_DIRECTORY = path.join(PROJECT_ROOT, 'temp');
const MIN_DURATION_SECONDS = 18;
const MAX_DURATION_SECONDS = 24;
const FFMPEG_TIMEOUT_MS = 45 * 1000;
const VIDEO_WIDTH = 720;
const VIDEO_HEIGHT = 1280;
const VIDEO_FPS = 24;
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
  const normalized = hook
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleUpperCase();
  const characters = Array.from(normalized);
  const concise = characters.length > 40
    ? `${characters.slice(0, 37).join('').trimEnd()}...`
    : normalized;
  const words = concise.split(/\s+/);
  if (words.length < 2 || concise.length <= 20) {
    return concise;
  }

  let firstLine = '';
  let secondLine = '';
  for (const word of words) {
    if (!firstLine || `${firstLine} ${word}`.length <= 17) {
      firstLine = firstLine ? `${firstLine} ${word}` : word;
    } else if (!secondLine || `${secondLine} ${word}`.length <= 17) {
      secondLine = secondLine ? `${secondLine} ${word}` : word;
    } else {
      secondLine = `${Array.from(secondLine).slice(0, 14).join('').trimEnd()}...`;
      break;
    }
  }
  return secondLine ? `${firstLine}\n${secondLine}` : firstLine;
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
  } catch (error) {
    throw new Error(
      `FFmpeg is required to render videos. Install an FFmpeg build with drawtext, or set FFMPEG_PATH and FFPROBE_PATH. ${error.message}`,
      { cause: error },
    );
  }
}

export function buildVisualInputLayout(scenes) {
  const overlayInputIndices = new Map();
  let nextInputIndex = scenes.length;
  scenes.forEach((scene, index) => {
    if (scene.polishPath) {
      overlayInputIndices.set(index, nextInputIndex);
      nextInputIndex += 1;
    }
  });
  return { overlayInputIndices, captionInputIndex: nextInputIndex };
}

export function buildSceneVideoFilter(scene, index, sceneDuration) {
  const phase = (index * 0.9).toFixed(2);
  const panX = `(in_w-out_w)*(0.5+0.45*sin(t*0.35+${phase}))`;
  const panY = `(in_h-out_h)*(0.5+0.45*cos(t*0.28+${phase}))`;
  const videoSourceFilters = scene.mediaType === 'video'
    ? `scale=${CINEMATIC_FRAME_WIDTH}:${CINEMATIC_FRAME_HEIGHT}:force_original_aspect_ratio=increase,crop=${CINEMATIC_FRAME_WIDTH}:${CINEMATIC_FRAME_HEIGHT},fps=${VIDEO_FPS},`
    : '';
  const sceneCrop = scene.cameraMotion === true
    ? `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:'${panX}':'${panY}'`
    : `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}`;
  return `[${index}:v]${videoSourceFilters}${sceneCrop},setsar=1,trim=duration=${sceneDuration},setpts=PTS-STARTPTS[scene${index}]`;
}

export async function renderShort({ voiceoverPath, hook, script, visualMood, subtitleBeats, outputPath }) {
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
    hookTextPath = path.join(TEMP_DIRECTORY, `hook-${randomUUID()}.txt`);
    await writeFile(hookTextPath, splitHookLines(hook?.trim() || fittedSubtitleBeats[0].text), 'utf8');
    const boldFontPath = await findBoldFont();
    const audioExtensions = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);
    const [soundEffects, audioTracks] = await Promise.all([
      listFiles(SFX_DIRECTORY, audioExtensions),
      listFiles(AUDIO_DIRECTORY, audioExtensions),
    ]);
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: voiceDurationSeconds,
      subtitleBeats: fittedSubtitleBeats,
      visualMood,
      workDirectory: visualWorkDirectory,
    });
    const { overlayInputIndices, captionInputIndex } = buildVisualInputLayout(visuals.scenes);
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
    const hookFont = boldFontPath
      ? `fontfile='${escapeFilterPath(boldFontPath)}'`
      : "font='Sans'";
    let hookCardFilter;
    try {
      hookCardFilter = `drawbox=x=36:y=345:w=648:h=200:color=black@0.7:t=fill:enable='between(t,0,2)',drawtext=${hookFont}:textfile='${escapeFilterPath(hookTextPath)}':fontcolor=0xFFE600:fontsize=55:borderw=3:bordercolor=black:shadowcolor=black@0.85:shadowx=3:shadowy=4:x=(w-text_w)/2:y=h*0.27+(200-text_h)/2:line_spacing=8:enable='between(t,0,2)'`;
    } catch (error) {
      console.warn(`[render] Could not configure the hook card; rendering without it: ${error.message}`);
    }

    const createVideoFilter = (includeHookCard) => {
      const filters = [];
      const sceneLabels = [];
      visuals.scenes.forEach((scene, index) => {
        const sceneDuration = (scene.end - scene.start).toFixed(3);
        const label = `scene${index}`;
        filters.push(buildSceneVideoFilter(scene, index, sceneDuration));
        sceneLabels.push(`[${label}]`);
      });
      filters.push(`${sceneLabels.join('')}concat=n=${visuals.scenes.length}:v=1:a=0[vbase]`);
      let currentVideo = 'vbase';
      visuals.scenes.forEach((scene, index) => {
        const inputIndex = overlayInputIndices.get(index);
        if (inputIndex === undefined) return;
        const outputLabel = `polished${index}`;
        filters.push(
          `[${currentVideo}][${inputIndex}:v]overlay=x='2*sin(t*0.7)':y='3*cos(t*0.55)':shortest=1:eof_action=pass:enable='between(t,${scene.start.toFixed(3)},${scene.end.toFixed(3)})'[${outputLabel}]`,
        );
        currentVideo = outputLabel;
      });
      const captionRowHeight = visuals.captions.rowHeight;
      const captionRowExpression = visuals.captions.cues
        .map((caption, index) =>
          `if(between(t,${caption.start.toFixed(3)},${caption.end.toFixed(3)}),${index * captionRowHeight},`,
        )
        .join('')
        + `${visuals.captions.cues.length * captionRowHeight}`
        + ')'.repeat(visuals.captions.cues.length);
      filters.push(
        `[${captionInputIndex}:v]crop=${VIDEO_WIDTH}:${captionRowHeight}:0:'${captionRowExpression}'[activecaption]`,
      );
      filters.push(`[${currentVideo}][activecaption]overlay=0:850:shortest=1:eof_action=pass[captioned]`);
      currentVideo = 'captioned';
      if (includeHookCard && hookCardFilter) {
        filters.push(`[${currentVideo}]${hookCardFilter}[vhook]`);
        currentVideo = 'vhook';
      }
      filters.push(`[${currentVideo}]format=yuv420p[vout]`);
      return filters;
    };
    const voiceoverInputIndex = captionInputIndex + 1;
    const musicInputIndex = voiceoverInputIndex + 1;
    const tempoFilter = Math.abs(voiceoverTiming.tempo - 1) > 0.001
      ? `,atempo=${voiceoverTiming.tempo.toFixed(6)}`
      : '';
    const audioFilters = [
      `[${voiceoverInputIndex}:a]aresample=44100,aformat=channel_layouts=mono${tempoFilter},volume=1[voice]`,
      `[${musicInputIndex}:a]aresample=44100,aformat=channel_layouts=mono,volume=0.12[bgm]`,
    ];
    if (soundEffect) {
      audioFilters.push(
        `[${musicInputIndex + 1}:a]aresample=44100,aformat=channel_layouts=mono,atrim=duration=1.5,asetpts=PTS-STARTPTS,volume=0.85[sfx]`,
        '[voice][bgm][sfx]amix=inputs=3:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
      );
    } else {
      audioFilters.push(
        '[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
      );
    }
    const renderVideo = (videoFilters) => new Promise((resolve, reject) => {
      const command = ffmpeg();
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
      visuals.scenes.forEach((scene) => {
        command.input(scene.mediaPath);
        command.inputOptions(scene.mediaType === 'image'
          ? ['-loop', '1', '-framerate', String(VIDEO_FPS)]
          : ['-stream_loop', '-1']);
      });
      for (const scene of visuals.scenes) {
        if (scene.polishPath) {
          command.input(scene.polishPath).inputOptions(['-loop', '1', '-framerate', String(VIDEO_FPS)]);
        }
      }
      command.input(visuals.captions.path).inputOptions(['-loop', '1', '-framerate', String(VIDEO_FPS)]);
      command.input(voiceoverPath);
      command.input(backgroundMusic).inputOptions(['-stream_loop', '-1']);
      if (soundEffect) {
        command.input(soundEffect);
      }

      command.complexFilter([...videoFilters, ...audioFilters]);
      command.outputOptions([
        '-threads', '1',
        '-tune', 'fastdecode',
        '-filter_threads', '1',
        '-filter_complex_threads', '1',
        '-map', '[vout]',
        '-map', '[aout]',
        '-t', String(voiceDurationSeconds),
        '-shortest',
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
        '-movflags', '+faststart',
      ]);
      timeout = setTimeout(() => {
        try {
          command.kill('SIGKILL');
        } catch (error) {
          console.error('[render] Could not terminate FFmpeg after its timeout:', error);
        }
        finishWithError(new Error(`FFmpeg render timed out after ${FFMPEG_TIMEOUT_MS / 1000} seconds and was terminated.`));
      }, FFMPEG_TIMEOUT_MS);
      command
        .on('start', (commandLine) => console.info(`[render] FFmpeg command: ${commandLine}`))
        .on('error', (error, stdout, stderr) => {
          const diagnostic = typeof stderr === 'string'
            ? stderr.split(/\r?\n/).filter(Boolean).slice(-35).join('\n')
            : '';
          finishWithError(new Error(`FFmpeg render failed: ${error.message}${diagnostic ? `\n${diagnostic}` : ''}`, { cause: error }));
        })
        .on('end', finishSuccessfully)
        .save(outputPath);
    });

    let encodeStartedAt = Date.now();
    try {
      global.gc?.();
      console.info('[render] Starting FFmpeg encode...');
      await renderVideo(createVideoFilter(true));
      console.info(`[render] FFmpeg finished in ${((Date.now() - encodeStartedAt) / 1000).toFixed(1)}s`);
    } catch (error) {
      if (!hookCardFilter || !/drawtext|option ['"].*['"] not found/i.test(error.message)) {
        throw error;
      }
      console.warn(`[render] Hook-card drawtext failed; retrying without the hook overlay: ${error.message}`);
      await rm(outputPath, { force: true });
      global.gc?.();
      encodeStartedAt = Date.now();
      console.info('[render] Starting FFmpeg encode...');
      await renderVideo(createVideoFilter(false));
      console.info(`[render] FFmpeg finished in ${((Date.now() - encodeStartedAt) / 1000).toFixed(1)}s`);
    }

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
