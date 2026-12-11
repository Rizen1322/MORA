import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DesktopAudioQuality, PlaybackSettings, ToneSettings } from '@automix/core';
import { audioPreferences } from './recovery.mjs';

interface AudioPreferences {
  volume?: number;
  muted?: boolean;
  preDb?: number;
  playback?: PlaybackSettings;
  tone?: ToneSettings;
}

interface AudioSettings extends AudioPreferences {
  quality: DesktopAudioQuality;
  outputDevice: string;
}

export interface DesktopAppearance extends Record<string, unknown> {
  version: 1 | 2;
}

interface DesktopSettings extends Record<string, unknown> {
  audio: AudioSettings;
  appearance?: DesktopAppearance;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isDesktopAppearance(value: unknown): value is DesktopAppearance {
  return isObject(value) && (value.version === 1 || value.version === 2);
}

function normalize(raw: Record<string, unknown>): DesktopSettings {
  const audio = isObject(raw.audio) ? raw.audio : {};
  const { volume, userVolume, muted, preDb, playback, tone, ...otherAudio } = audio;
  const mode = audio.quality;
  const quality = mode === 'economy' || mode === 'high' || mode === 'lossless'
    ? mode : audio.hires === true ? 'lossless' : 'high';
  const outputDevice = typeof audio.outputDevice === 'string' && audio.outputDevice.length <= 4096
    ? audio.outputDevice : '';
  return { ...raw, appearance: isDesktopAppearance(raw.appearance) ? raw.appearance : undefined,
    audio: { ...otherAudio, ...audioPreferences({ volume, userVolume, muted, preDb, playback, tone }), quality, outputDevice } };
}

async function readFile(file: string) {
  try { return await fs.readFile(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function decode(bytes: Buffer | undefined): Record<string, unknown> | undefined {
  if (!bytes) return;
  try {
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (isObject(raw) && (raw.dataDir == null || typeof raw.dataDir === 'string')) return raw;
  } catch { /* malformed JSON */ }
}

async function readSettings(file: string) {
  const primary = await readFile(file);
  const raw = decode(primary);
  if (raw) return { raw, knownGood: primary };
  const backup = await readFile(`${file}.bak`);
  const recovered = decode(backup);
  if (recovered) return { raw: recovered, knownGood: backup, damaged: primary };
  if (primary || backup) throw Error('Не удалось прочитать desktop.json и восстановить настройки из резервной копии');
  return { raw: {} };
}

async function atomicWrite(file: string, contents: string | Buffer) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx', flush: true });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function openDesktopSettings(profile: string) {
  const file = path.join(profile, 'desktop.json');
  let settings = normalize((await readSettings(file)).raw);
  let tail = Promise.resolve();

  const update = (patch: (current: DesktopSettings) => Partial<DesktopSettings>) => {
    const write = tail.then(async () => {
      const { raw, knownGood, damaged } = await readSettings(file);
      const current = normalize(raw);
      const next = { ...current, ...patch(current) };
      const contents = JSON.stringify(next, null, 2);
      await fs.mkdir(profile, { recursive: true });
      if (damaged) await atomicWrite(`${file}.corrupt-${randomUUID()}`, damaged);
      if (!damaged) await atomicWrite(`${file}.bak`, knownGood ?? contents);
      await atomicWrite(file, contents);
      settings = next;
    });
    tail = write.catch(() => {});
    return write;
  };

  return {
    get current() { return settings; },
    saveAudio(values: unknown, device?: string) {
      const preferences = audioPreferences(values);
      if (device === undefined && !Object.keys(preferences).length) return Promise.resolve();
      return update(current => ({
        audio: { ...current.audio, ...preferences, ...(device === undefined ? {} : { outputDevice: device }) },
      }));
    },
    saveQuality(quality: DesktopAudioQuality) {
      return update(current => ({ audio: { ...current.audio, quality } }));
    },
    saveAppearance(appearance: DesktopAppearance) { return update(() => ({ appearance })); },
    saveDiscordRpc(discordRpc: boolean) { return update(() => ({ discordRpc })); },
    flush() { return tail; },
  };
}
