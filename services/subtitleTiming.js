export function fitSubtitleBeatsToDuration(subtitleBeats, durationSeconds) {
  const lastBeatEnd = Math.max(...subtitleBeats.map((beat) => beat.end));
  if (Math.abs(lastBeatEnd - durationSeconds) < 0.001) {
    return subtitleBeats;
  }

  const scale = durationSeconds / lastBeatEnd;
  return subtitleBeats.map((beat) => ({
    ...beat,
    start: beat.start * scale,
    end: beat.end * scale,
  }));
}

export function groupSubtitleBeats(subtitleBeats, minWords = 2, maxWords = 3) {
  if (!Array.isArray(subtitleBeats)) return [];
  const wordCues = subtitleBeats
    .filter((beat) => beat && typeof beat.text === 'string')
    .flatMap((beat) => {
      const start = Number(beat.start);
      const end = Number(beat.end);
      const words = beat.text.trim().split(/\s+/u).filter(Boolean);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !words.length) {
        return [];
      }
      const wordDuration = (end - start) / words.length;
      return words.map((text, index) => ({
        text,
        start: start + wordDuration * index,
        end: index === words.length - 1 ? end : start + wordDuration * (index + 1),
      }));
    })
    .sort((left, right) => left.start - right.start);
  if (!wordCues.length) return [];

  const minimum = Math.max(1, Math.floor(minWords));
  const maximum = Math.max(minimum, Math.floor(maxWords));
  const groups = [];
  for (let index = 0; index < wordCues.length;) {
    const remaining = wordCues.length - index;
    const size = remaining === 1
      ? 1
      : remaining === maximum + 1
        ? minimum
        : Math.min(maximum, remaining);
    const words = wordCues.slice(index, index + size);
    groups.push({
      start: words[0].start,
      end: words.at(-1).end,
      text: words.map(({ text }) => text).join(' '),
      words,
    });
    index += size;
  }
  return groups;
}
