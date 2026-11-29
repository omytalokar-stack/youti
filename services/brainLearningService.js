import { diagnoseChannelPerformance } from './geminiService.js';
import { fetchRecentVideoPerformance } from './youtubeService.js';

export async function refreshChannelBrain(memory, channelId) {
  const recentVideoMetrics = await fetchRecentVideoPerformance(channelId);
  const diagnosis = await diagnoseChannelPerformance(recentVideoMetrics);
  const generatedAt = new Date();

  memory.recentVideoMetrics = recentVideoMetrics;
  memory.brainDiagnosis = {
    ...diagnosis,
    generatedAt,
  };
  const experimentNotes = [...(memory.experimentNotes ?? []), {
    hookAngle: diagnosis.hookAngle,
    visualMood: diagnosis.visualMood,
    pacing: diagnosis.pacing,
    note: diagnosis.experimentNote,
    basedOnVideoIds: recentVideoMetrics.map(({ videoId }) => videoId),
    createdAt: generatedAt,
  }];
  memory.experimentNotes = experimentNotes.slice(-20);
  await memory.save();

  return { recentVideoMetrics, learning: diagnosis };
}
