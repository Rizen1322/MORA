import type { ToneSettings } from '@automix/core';

const STORAGE_KEY = 'mora.deviceEqProfiles.v1';

export type DeviceEqMap = Record<string, ToneSettings>;

function readMap(): DeviceEqMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as DeviceEqMap) : {};
  } catch {
    return {};
  }
}

function writeMap(next: DeviceEqMap): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota issues.
  }
}

export function deviceProfileKey(deviceId: string): string {
  return deviceId || 'default';
}

export function getDeviceEqProfile(deviceId: string): ToneSettings | null {
  const map = readMap();
  const entry = map[deviceProfileKey(deviceId)];
  return entry && Array.isArray(entry.gains) ? entry : null;
}

export function saveDeviceEqProfile(deviceId: string, tone: ToneSettings): void {
  const map = readMap();
  map[deviceProfileKey(deviceId)] = { ...tone, gains: [...tone.gains] };
  writeMap(map);
}

export function deleteDeviceEqProfile(deviceId: string): void {
  const map = readMap();
  delete map[deviceProfileKey(deviceId)];
  writeMap(map);
}

export function exportDeviceEqProfiles(): DeviceEqMap {
  return readMap();
}

export function importDeviceEqProfiles(incoming: unknown): void {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return;
  const clean: DeviceEqMap = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v && typeof v === 'object' && Array.isArray((v as ToneSettings).gains)) {
      clean[k] = v as ToneSettings;
    }
  }
  writeMap(clean);
}
