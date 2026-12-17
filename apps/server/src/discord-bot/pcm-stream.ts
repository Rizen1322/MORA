import { Readable } from 'node:stream';
import { normalizationGain } from '@automix/core';
import type { Services } from '../app.ts';
import { PRIORITY } from '../analysis.ts';
import { getSettings } from '../automix.ts';
import type { TrackRow } from '../library.ts';

export const DISCORD_SAMPLE_RATE = 48000;
const CHUNK_FRAMES = 4800; // 100 ms of 48kHz stereo float PCM per read

/**
 * Converts interleaved stereo float32le PCM to signed 16-bit integer little-endian PCM,
 * applying linear loudness gain with soft clipping to [-1, 1].
 */
export function float32ToInt16Pcm(src: Buffer, gainLinear = 1): Buffer {
  const sampleCount = Math.floor(src.length / 4);
  const out = Buffer.allocUnsafe(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    let v = src.readFloatLE(i * 4) * gainLinear;
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    else if (!Number.isFinite(v)) v = 0;
    out.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return out;
}

export interface OpenedTrackPcm {
  track: TrackRow;
  key: string;
  entry: ReturnType<Services['pcm']['open']>;
  gainLinear: number;
}

/**
 * Resolves any MORA track (local, Yandex, SoundCloud, YouTube/YT Music, etc.)
 * into a 48 kHz PcmCache entry and computes loudness normalization gain.
 */
export async function openTrackPcm(
  s: Services,
  trackId: string,
  role: 'current' | 'next' | 'candidate' = 'current',
): Promise<OpenedTrackPcm> {
  let t = s.lib.media(trackId);
  if (!t) throw new Error('Трек не найден в библиотеке');
  if (t.status === 'missing') throw new Error(t.error ?? 'Файл трека не найден');
  const caps = s.providers.caps(t.provider);
  if (!caps?.playback) throw new Error('Источник не поддерживает воспроизведение');

  if (t.provider === 'yandex') {
    t = await s.providers.yandex.restoreSavedAudio(t, role === 'candidate' ? 3 : role === 'next' ? 1 : 0);
  }

  let input: string | undefined;
  const cached = s.pcm.status(t.content_hash, DISCORD_SAMPLE_RATE);
  if (t.provider === 'yandex' && (!cached || cached.error)) {
    input = await s.lib.resolveMediaPath(t.id);
    t = s.lib.get(t.id) ?? t;
  }

  const key = s.publicMusic.pcmKey(t.id, t.content_hash);
  const entry = s.pcm.open(
    key,
    DISCORD_SAMPLE_RATE,
    (signal) => (input ? Promise.resolve(input) : s.publicMusic.playbackInput(t.id, signal)),
    t.duration,
    caps.caching !== 'persistent',
  );
  s.pcm.pin(key, DISCORD_SAMPLE_RATE, role === 'candidate' ? 30_000 : 10 * 60_000);
  s.analysis.prioritize([t.id], role === 'current' ? PRIORITY.current : role === 'next' ? PRIORITY.next : PRIORITY.wave);

  const loudness = s.analysis.get(t.content_hash);
  const target = getSettings(s.db).automix.loudnessTarget;
  const gainDb = !s.lib.mixingPolicy.get(t.provider) || target === null
    ? 0
    : loudness
      ? normalizationGain(loudness, target)
      : -6;
  const gainLinear = Math.pow(10, gainDb / 20);

  return { track: t, key, entry, gainLinear };
}

/**
 * Streams 48kHz stereo s16le PCM from MORA's PcmCache starting at `startSec`.
 */
export class PcmCacheStream extends Readable {
  private cursorFrame: number;
  private reading = false;
  private stopped = false;
  private chunkIndex = 0;

  constructor(
    private readonly pcm: Services['pcm'],
    private readonly entry: ReturnType<Services['pcm']['open']>,
    startSec = 0,
    private readonly gainLinear = 1,
    private readonly onChunk?: (info: { bytes: number; peak: number; chunkIndex: number }) => void,
  ) {
    super({ highWaterMark: CHUNK_FRAMES * 2 * 2 * 4 });
    this.cursorFrame = Math.max(0, Math.floor(startSec * DISCORD_SAMPLE_RATE));
  }

  override _read(): void {
    if (this.reading || this.stopped) return;
    this.reading = true;
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      while (!this.stopped) {
        const res = await this.pcm.read(this.entry, this.cursorFrame, CHUNK_FRAMES);
        if (this.stopped) return;

        if (res.data.length === 0) {
          if (res.complete) {
            this.stopped = true;
            this.push(null);
            return;
          }
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }

        const framesRead = Math.floor(res.data.length / 8); // 2 channels * 4 bytes (f32le)
        this.cursorFrame += framesRead;
        const s16 = float32ToInt16Pcm(res.data, this.gainLinear);
        this.chunkIndex++;
        if (this.onChunk) {
          let maxAbs = 0;
          const samples = Math.floor(s16.length / 2);
          for (let i = 0; i < samples; i += 8) {
            const v = Math.abs(s16.readInt16LE(i * 2));
            if (v > maxAbs) maxAbs = v;
          }
          this.onChunk({ bytes: s16.length, peak: Math.min(1, maxAbs / 32767), chunkIndex: this.chunkIndex });
        }
        const keepGoing = this.push(s16);

        if (res.complete && framesRead < CHUNK_FRAMES) {
          this.stopped = true;
          this.push(null);
          return;
        }
        if (!keepGoing) break;
      }
    } catch (err) {
      if (!this.stopped) {
        this.stopped = true;
        this.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      this.reading = false;
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.stopped = true;
    callback(error);
  }
}
