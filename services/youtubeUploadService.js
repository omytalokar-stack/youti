import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { google } from 'googleapis';
import YouTubeCredential from '../models/YouTubeCredential.js';
import { getAuthorizedYouTubeClient } from './youtubeService.js';
import {
  CHANNEL_SEO_HASHTAGS,
  normalizeSeoTags,
  normalizeShortsTitle,
} from './seoMetadata.js';

const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const DESCRIPTION_HASHTAGS = CHANNEL_SEO_HASHTAGS;

function appendShortsTitle(title) {
  return normalizeShortsTitle(title);
}

function appendDescriptionHashtags(description) {
  const body = description
    .split(/\r?\n/u)
    .map((line) => line.replace(/#[\p{L}\p{N}_]+/gu, ' ').replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n');
  const hashtags = DESCRIPTION_HASHTAGS.join(' ');
  const separator = body ? '\n' : '';
  const availableLength = 5000 - separator.length - hashtags.length;
  const clippedBody = body.slice(0, availableLength).trimEnd();
  return `${clippedBody}${clippedBody ? separator : ''}${hashtags}`;
}

export function prepareYouTubeSnippet({ title, description, tags }) {
  if (!title?.trim()) {
    throw new Error('YouTube video title must contain searchable text.');
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 5000) {
    throw new Error('YouTube video description must contain text and not exceed 5,000 characters.');
  }
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
    throw new Error('YouTube video tags must be an array of strings.');
  }
  return {
    title: appendShortsTitle(title),
    description: appendDescriptionHashtags(description),
    tags: normalizeSeoTags(tags),
  };
}

export function normalizeYouTubeUploadError(error) {
  const providerErrors = [
    error?.response?.data?.error?.errors,
    error?.cause?.errors,
  ].filter(Array.isArray).flat();
  const uploadLimitReached = providerErrors.some((providerError) => providerError?.reason === 'uploadLimitExceeded')
    || /exceeded the number of videos they may upload/i.test(error?.message ?? '');
  if (!uploadLimitReached) {
    return error;
  }

  const normalizedError = new Error(
    'YouTube daily upload limit reached for this channel. Try again after 24 hours.',
    { cause: error },
  );
  normalizedError.statusCode = 429;
  return normalizedError;
}

export async function uploadVideoToYouTube(
  channelId,
  { filePath, title, description, tags },
  { privacyStatus: requestedPrivacyStatus } = {},
) {
  const credential = await YouTubeCredential.findOne({ channelId }).lean();
  if (!credential) {
    const error = new Error('YouTube channel is not connected. Connect it in Settings before publishing.');
    error.statusCode = 401;
    throw error;
  }
  if (!credential.grantedScopes?.includes(UPLOAD_SCOPE)) {
    const error = new Error('YouTube upload permission is missing. Reconnect this channel in Settings and approve the new upload permission.');
    error.statusCode = 403;
    throw error;
  }
  if (!title?.trim()) {
    throw new Error('YouTube SEO title must contain searchable text.');
  }
  if (typeof description !== 'string' || description.length > 5000) {
    throw new Error('YouTube video description must not exceed 5,000 characters.');
  }
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
    throw new Error('YouTube video tags must be an array of strings.');
  }
  const snippet = prepareYouTubeSnippet({ title, description, tags });
  const { title: uploadTitle, description: uploadDescription, tags: uploadTags } = snippet;
  if (!uploadTitle || Array.from(uploadTitle).length >= 55) {
    throw new Error('YouTube SEO title must be under 55 characters.');
  }

  const videoFile = await stat(filePath).catch((cause) => {
    throw new Error(`Rendered video file is unavailable: ${cause.message}`, { cause });
  });
  if (!videoFile.isFile() || videoFile.size === 0) {
    throw new Error('Rendered video file is empty or invalid.');
  }

  const privacyStatus = requestedPrivacyStatus;
  if (!['private', 'public'].includes(privacyStatus)) {
    throw new Error('A saved channel publishPrivacy of "private" or "public" is required for YouTube uploads.');
  }
  const categoryId = process.env.YOUTUBE_CATEGORY_ID || '22';
  if (!/^\d+$/.test(categoryId)) {
    throw new Error('YOUTUBE_CATEGORY_ID must contain only digits.');
  }
  const madeForKidsSetting = process.env.YOUTUBE_MADE_FOR_KIDS || 'false';
  if (!['true', 'false'].includes(madeForKidsSetting.toLowerCase())) {
    throw new Error('YOUTUBE_MADE_FOR_KIDS must be true or false.');
  }
  const auth = await getAuthorizedYouTubeClient(channelId);
  const youtube = google.youtube({ version: 'v3', auth });
  console.info('[youtube] Uploading video...');
  let response;
  try {
    response = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title: uploadTitle,
          description: uploadDescription,
          categoryId,
          tags: uploadTags,
        },
        status: {
          privacyStatus,
          selfDeclaredMadeForKids: madeForKidsSetting.toLowerCase() === 'true',
        },
      },
      media: {
        body: createReadStream(filePath),
      },
    });
  } catch (error) {
    throw normalizeYouTubeUploadError(error);
  }

  const videoId = response.data.id;
  if (!videoId) {
    throw new Error('YouTube upload completed without returning a video ID.');
  }
  console.info(`[youtube] Upload complete: ${videoId}`);
  return {
    videoId,
    title: response.data.snippet?.title ?? uploadTitle,
    privacyStatus: response.data.status?.privacyStatus ?? privacyStatus,
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
  };
}
