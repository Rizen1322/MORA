export interface MixExportChapter {
  index: number;
  trackId: string;
  title: string;
  artist: string;
  startSec: number;
  endSec: number;
  style?: string;
}

function formatTxtTimestamp(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatCueTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalFrames = Math.round(safe * 75);
  const ff = totalFrames % 75;
  const totalSec = Math.floor(totalFrames / 75);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`;
}

function escapeCue(value: string): string {
  return value.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim();
}

/** Builds a human-readable TXT or standard CUE sheet tracklist for an exported mix. */
export function buildMixTracklist(
  chapters: MixExportChapter[],
  format: 'txt' | 'cue',
  mixTitle?: string,
): string {
  const title = (mixTitle ?? 'MORA Mix').trim() || 'MORA Mix';
  if (format === 'cue') {
    const lines: string[] = [
      'REM GENERATOR "MORA AutoMix"',
      `TITLE "${escapeCue(title)}"`,
      'FILE "mix.wav" WAVE',
    ];
    chapters.forEach((ch, idx) => {
      const trackNo = String(idx + 1).padStart(2, '0');
      lines.push(`  TRACK ${trackNo} AUDIO`);
      lines.push(`    TITLE "${escapeCue(ch.title || `Track ${idx + 1}`)}"`);
      if (ch.artist.trim()) lines.push(`    PERFORMER "${escapeCue(ch.artist)}"`);
      if (ch.style) lines.push(`    REM STYLE "${escapeCue(ch.style)}"`);
      lines.push(`    INDEX 01 ${formatCueTimestamp(ch.startSec)}`);
    });
    return `${lines.join('\n')}\n`;
  }

  const lines: string[] = [`${title}`, '='.repeat(Math.min(60, Math.max(12, title.length))), ''];
  chapters.forEach((ch, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const artistTitle = ch.artist.trim() ? `${ch.artist.trim()} — ${ch.title || `Track ${idx + 1}`}` : (ch.title || `Track ${idx + 1}`);
    const styleSuffix = ch.style ? ` [${ch.style}]` : '';
    lines.push(`[${formatTxtTimestamp(ch.startSec)}] ${num}. ${artistTitle}${styleSuffix}`);
  });
  return `${lines.join('\n')}\n`;
}
