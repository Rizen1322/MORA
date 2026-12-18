import { FLAT_TONE, sanitizePlayback, type PlaybackSettings, type ToneSettings } from '@automix/core';

export type ListeningMode = PlaybackSettings & { reverbMix: number };

// Round the tape-speed ratio 2^(semitones/12) to the player's 0.01× step.
export const listeningModes = [
  { name: 'Slowed', speed: .89, semitones: -2, reverbMix: 0 },
  { name: 'Slowed + Reverb', speed: .84, semitones: -3, reverbMix: .24 },
  { name: 'Sped Up', speed: 1.12, semitones: 2, reverbMix: 0 },
  { name: 'Nightcore', speed: 1.19, semitones: 3, reverbMix: 0 },
  { name: 'Reverb', speed: 1, semitones: 0, reverbMix: .30 },
] as const;

export function sameMode(a: ListeningMode | null, b: ListeningMode) {
  return a !== null && a.speed === b.speed && a.semitones === b.semitones && a.reverbMix === b.reverbMix;
}

export function listeningTone(tone: ToneSettings, mode: ListeningMode | null): ToneSettings {
  if (!mode) return tone;
  // Both engines gate the room with tone.enabled. Keep a bypassed EQ inaudible.
  if (!tone.enabled && !mode.reverbMix) return tone;
  const base = tone.enabled ? tone : FLAT_TONE;
  // The room scales the dry path by (1 - mix). Recover 75% of that loss
  // in dB before the peak limiter, leaving headroom for the wet signal.
  const makeup = -15 * Math.log10(1 - mode.reverbMix);
  return { ...base, enabled: true, reverbMix: mode.reverbMix, preampDb: Math.min(6, base.preampDb + makeup) };
}

const key = 'mora.listening-mode.v1';
export function readListeningMode(): ListeningMode | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!value || !Number.isFinite(value.speed) || !Number.isFinite(value.semitones)
      || !Number.isFinite(value.reverbMix) || value.reverbMix < 0 || value.reverbMix > .35) return null;
    return { ...sanitizePlayback(value), reverbMix: value.reverbMix };
  } catch { return null; }
}

export function rememberListeningMode(mode: ListeningMode | null) {
  try {
    if (mode) localStorage.setItem(key, JSON.stringify(mode));
    else localStorage.removeItem(key);
  } catch { /* The in-memory mode still works without storage. */ }
}
