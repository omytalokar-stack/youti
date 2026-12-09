import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import BrainMemory from '../models/BrainMemory.js';
import VideoLog from '../models/VideoLog.js';
import YouTubeCredential from '../models/YouTubeCredential.js';
import { generateAutomatedShort } from './geminiService.js';
import { refreshChannelBrain } from './brainLearningService.js';
import { assertFfmpegAvailable, renderShort } from './renderService.js';
import { generateVoiceover } from './ttsService.js';
import { fetchChannelSummary } from './youtubeService.js';
import { uploadVideoToYouTube } from './youtubeUploadService.js';
import { runPreviewStage, runPublishStage } from './publishStage.js';
import { fetchRecentVideoTopics } from './scriptService.js';
import { recordPangeVideoUpload } from './pangeSystemService.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP_DIRECTORY = path.join(PROJECT_ROOT, 'temp');
const RENDERS_DIRECTORY = path.join(PROJECT_ROOT, 'renders');
const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
let renderQueue = Promise.resolve();
let renderQueuePending = 0;
let renderQueueActive = false;

export function withSequentialRenderLock(task) {
  if (typeof task !== 'function') {
    throw new TypeError('A task function is required for the sequential render lock.');
  }
  renderQueuePending += 1;
  const result = renderQueue.then(async () => {
    renderQueuePending -= 1;
    renderQueueActive = true;
    try {
      return await task();
    } finally {
      renderQueueActive = false;
    }
  });
  renderQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function isRenderPipelineBusy() {
  return renderQueueActive || renderQueuePending > 0;
}

export function runIfRenderPipelineIdle(task) {
  if (isRenderPipelineBusy()) return null;
  return withSequentialRenderLock(task);
}

async function renderAutomatedShort(channelId, runStage = runPublishStage) {
  await runStage('preparing-workspace', async () => {
    await mkdir(TEMP_DIRECTORY, { recursive: true });
    await mkdir(RENDERS_DIRECTORY, { recursive: true });
  });
  const voiceoverPath = path.join(TEMP_DIRECTORY, `voiceover-${randomUUID()}.mp3`);
  const renderPath = path.join(RENDERS_DIRECTORY, 'short_output.mp4');

  let pipelineError;
  try {
    await runStage('checking-video-tools', () => assertFfmpegAvailable());
    const memory = await runStage('loading-channel-memory', () => BrainMemory.findOneAndUpdate(
      { channelId },
      { $setOnInsert: { channelId } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    ));
    const channel = await runStage('loading-youtube-channel', () => fetchChannelSummary(channelId));
    const recentVideos = await runStage('loading-recent-video-history', () =>
      fetchRecentVideoTopics(channelId));
    const { learning, learningWarning } = await runStage('learning-from-channel-analytics', () =>
      refreshChannelBrain(memory, channelId));
    const generated = await runStage('generating-short-script', () =>
      generateAutomatedShort(memory, channel, recentVideos, learning));
    await runStage('validating-generated-metadata', () => {
      if (!generated.title.trim() || generated.title.length > 100 || generated.description.length > 5000) {
        throw new Error('Gemini generated YouTube metadata outside the supported title or description length.');
      }
    });
    await runStage('generating-voiceover', () => generateVoiceover(generated.script, voiceoverPath));
    const rendered = await runStage('rendering-video', () => renderShort({
      voiceoverPath,
      hook: generated.hook,
      script: generated.script,
      visualMood: learning.visualMood,
      subtitleBeats: generated.subtitleBeats,
      outputPath: renderPath,
    }));
    return { memory, generated, rendered, learningWarning, pangeStrategy: learning.pangeSystem };
  } catch (error) {
    pipelineError = error;
    throw error;
  } finally {
    try {
      await runStage('cleaning-temporary-files', () => rm(voiceoverPath, { force: true }));
    } catch (cleanupError) {
      if (pipelineError) {
        console.error('[render] temporary-file cleanup also failed after the pipeline error.');
        console.error(cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
}

export async function previewAutomatedShort(channelId) {
  return withSequentialRenderLock(async () => {
    const { generated, rendered } = await renderAutomatedShort(channelId, runPreviewStage);
    return {
      ok: true,
      videoUrl: '/renders/short_output.mp4',
      title: generated.title,
      hook: generated.hook,
      script: generated.script,
      durationSeconds: rendered.durationSeconds,
    };
  });
}

export async function publishAutomatedShort(channelId) {
  return withSequentialRenderLock(async () => {
    const credential = await runPublishStage('loading-channel-credentials', () =>
      YouTubeCredential.findOne({ channelId }).lean());
    if (!credential) {
      const error = new Error('YouTube channel is not connected.');
      error.statusCode = 401;
      throw error;
    }
    if (!credential.grantedScopes?.includes(UPLOAD_SCOPE)) {
      const error = new Error('Upload permission has not been granted for this channel. Reconnect it in Settings before automation can publish.');
      error.statusCode = 403;
      throw error;
    }

    let renderedOutputPath;
    try {
      const { memory, generated, rendered, learningWarning, pangeStrategy } = await renderAutomatedShort(channelId);
      renderedOutputPath = rendered.outputPath;
      const publishPrivacy = memory.publishPrivacy ?? 'private';
      const uploaded = await runPublishStage('uploading-to-youtube', () => uploadVideoToYouTube(channelId, {
        filePath: rendered.outputPath,
        title: generated.title,
        description: generated.description,
        tags: generated.tags,
      }, { privacyStatus: publishPrivacy }));

      await runPublishStage('saving-upload-record', () => VideoLog.findOneAndUpdate(
        { channelId, videoId: uploaded.videoId },
        {
          $set: {
            channelId,
            videoId: uploaded.videoId,
            title: uploaded.title,
            hookUsed: generated.hook,
            tags: generated.tags,
            uploadDate: new Date(),
            status: uploaded.privacyStatus,
          },
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      ));
      try {
        await recordPangeVideoUpload(channelId, {
          videoId: uploaded.videoId,
          title: generated.title,
          hookUsed: generated.hook,
          description: generated.description,
          tags: generated.tags,
          strategy: pangeStrategy,
        });
      } catch (error) {
        console.error(`[pange] Could not save upload snapshot for ${uploaded.videoId}:`, error);
      }
      memory.lastAutonomousRun = new Date();
      await runPublishStage('saving-channel-memory', () => memory.save());

      return {
        channelId,
        videoId: uploaded.videoId,
        title: uploaded.title,
        url: uploaded.url,
        privacyStatus: uploaded.privacyStatus,
        durationSeconds: rendered.durationSeconds,
        script: generated.script,
        scriptSource: generated.scriptSource,
        visualMode: rendered.visualMode,
        uploadedAt: memory.lastAutonomousRun.toISOString(),
        ...(learningWarning ? { learningWarning } : {}),
      };
    } finally {
      if (renderedOutputPath) {
        await rm(renderedOutputPath, { force: true });
      }
    }
  });
}
