import { memo } from 'react';
import { estimateLyricWords, type TimedWordLine } from '../lib/lyrics-sync.ts';

export { estimateLyricWords };

/** Inactive lines receive a constant clock so playback ticks only redraw current words. */
export const WordLyricLine = memo(function WordLyricLine({
  line,
  secondary,
  index,
  now,
  active,
  past,
  onSeek,
}: {
  line: TimedWordLine;
  secondary?: TimedWordLine;
  index: number;
  now: number;
  active: boolean;
  past: boolean;
  onSeek: (time: number) => void;
}) {
  const renderWords = (item: TimedWordLine, emptyFallback: string) =>
    item.words.length
      ? item.words.map((word, i) => (
        <span
          key={i}
          className={`lyrics-word ${now >= word.t && now < word.end ? 'now' : now >= word.end ? 'past' : ''}`}
        >
          {word.text}
        </span>
      ))
      : item.text || emptyFallback;

  return (
    <button
      data-line={index}
      className={`lyrics-line ${active ? 'now' : past ? 'past' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSeek(line.t)}
    >
      <span className="lyrics-primary">{renderWords(line, '♪')}</span>
      {secondary && (secondary.words.length > 0 || secondary.text.trim().length > 0) && (
        <span className="lyrics-subline">{renderWords(secondary, '')}</span>
      )}
    </button>
  );
});
