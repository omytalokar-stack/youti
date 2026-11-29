import { diagnoseChannelPerformance } from './geminiService.js';
import { fetchRecentVideoPerformance } from './youtubeService.js';

const DIAGNOSIS_FIELDS = ['diagnosis', 'hookAngle', 'visualMood', 'pacing', 'experimentNote'];

function getSavedMetrics(memory) {
  if (!Array.isArray(memory.recentVideoMetrics) || memory.recentVideoMetrics.length === 0) {
    return null;
  }
  return memory.recentVideoMetrics.map((video) => ({
    videoId: video.videoId,
    title: video.title,
    uploadDate: video.uploadDate,
    views: video.views,
    averageViewDuration: video.averageViewDuration,
    averageViewPercentage: video.averageViewPercentage,
  }));
}

function getSavedDiagnosis(memory) {
  const diagnosis = memory.brainDiagnosis;
  if (
    !diagnosis ||
    DIAGNOSIS_FIELDS.some((field) => typeof diagnosis[field] !== 'string' || !diagnosis[field].trim())
  ) {
    return null;
  }
  return Object.fromEntries(DIAGNOSIS_FIELDS.map((field) => [field, diagnosis[field].trim()]));
}

export async function refreshChannelBrain(
  memory,
  channelId,
  {
    fetchMetrics = fetchRecentVideoPerformance,
    diagnose = diagnoseChannelPerformance,
  } = {},
) {
  const warnings = [];
  let metricsRefreshed = false;
  let recentVideoMetrics;
  try {
    recentVideoMetrics = await fetchMetrics(channelId);
    metricsRefreshed = true;
  } catch (error) {
    recentVideoMetrics = getSavedMetrics(memory);
    if (!recentVideoMetrics) throw error;
    const warning = 'YouTube Analytics did not refresh; the last saved real metrics were used.';
    warnings.push(warning);
    console.warn(`[brain] ${warning}`, error);
  }

  let diagnosisRefreshed = false;
  let diagnosis;
  try {
    diagnosis = await diagnose(recentVideoMetrics);
    diagnosisRefreshed = true;
  } catch (error) {
    diagnosis = getSavedDiagnosis(memory);
    if (!diagnosis) throw error;
    const warning = 'Gemini diagnosis was unavailable; the last saved diagnosis was used.';
    warnings.push(warning);
    console.warn(`[brain] ${warning}`, error);
  }

  const generatedAt = new Date();

  if (metricsRefreshed) {
    memory.recentVideoMetrics = recentVideoMetrics;
  }
  if (diagnosisRefreshed) {
    memory.brainDiagnosis = { ...diagnosis, generatedAt };
    memory.experimentNotes = [...(memory.experimentNotes ?? []), {
      hookAngle: diagnosis.hookAngle,
      visualMood: diagnosis.visualMood,
      pacing: diagnosis.pacing,
      note: diagnosis.experimentNote,
      basedOnVideoIds: recentVideoMetrics.map(({ videoId }) => videoId),
      createdAt: generatedAt,
    }].slice(-20);
  }
  if (metricsRefreshed || diagnosisRefreshed) {
    await memory.save();
  }

  return {
    recentVideoMetrics,
    learning: diagnosis,
    ...(warnings.length ? { learningWarning: warnings.join(' ') } : {}),
  };
}
