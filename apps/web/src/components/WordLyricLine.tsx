import {memo} from 'react';
import type {Lyrics} from '../lib/api.ts';

export function estimateLyricWords(line: Lyrics['lines'][number], next: number | undefined, duration: number) {
  if (line.words?.length) return { ...line, words: line.words };
  const tokens = line.text.match(/\s*\S+\s*/gu) ?? [];
  const weights = tokens.map(token => Math.max(1, [...token.trim()].length));
  const weight = weights.reduce((sum, length) => sum + length, 0);
  const boundary = next ?? (duration > line.t ? duration : Infinity);
  const span = Math.min(boundary - line.t, Math.max(0.65, tokens.length * 0.62));
  if (!weight || span <= 0) return { ...line, words: [] };
  let time = line.t;
  const words = tokens.map((text, index) => {
    const t = time;
    time += span * weights[index] / weight;
    return { t, end: time, text };
  });
  return { ...line, words };
}

/** Inactive lines receive a constant clock so playback ticks only redraw current words. */
export const WordLyricLine=memo(function WordLyricLine({line,index,now,active,past,onSeek}:{
  line:NonNullable<Lyrics['wordLines']>[number];index:number;now:number;active:boolean;past:boolean;onSeek:(time:number)=>void;
}){
  return <button data-line={index} className={`lyrics-line ${active?'now':past?'past':''}`}
    aria-current={active?'true':undefined} onClick={()=>onSeek(line.t)}>
    {line.words.length
      ? line.words.map((word,i)=><span key={i} className={`lyrics-word ${now>=word.t&&now<word.end?'now':now>=word.end?'past':''}`}>{word.text}</span>)
      : line.text || '♪'}
  </button>;
});
