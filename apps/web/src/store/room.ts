import { create } from 'zustand';
import type { ListenRoom } from '../lib/api.ts';
import type { RoomMode } from '../lib/room-client.ts';

export interface RoomMembership {
  mode: RoomMode;
  relayUrl: string;
  code: string;
  memberId: string;
  hostToken: string;
  name?: string;
  syncEnabled: boolean;
}

export type RoomConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

interface RoomUiState {
  room: ListenRoom | null;
  membership: RoomMembership | null;
  connectionState: RoomConnectionState;
  realtime: boolean;
  pingMs: number | null;
  clockOffsetMs: number;
  autoEnqueueGuests: boolean;
  setSnapshot: (patch: Partial<Omit<RoomUiState, 'setSnapshot' | 'setAutoEnqueueGuests'>>) => void;
  setAutoEnqueueGuests: (enabled: boolean) => void;
}

const AUTO_ENQUEUE_KEY = 'mora.listenRoom.autoEnqueueGuests';

function initialAutoEnqueue(): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(AUTO_ENQUEUE_KEY) !== '0';
  } catch {
    return true;
  }
}

export const useRoomStore = create<RoomUiState>((set) => ({
  room: null,
  membership: null,
  connectionState: 'idle',
  realtime: false,
  pingMs: null,
  clockOffsetMs: 0,
  autoEnqueueGuests: initialAutoEnqueue(),
  setSnapshot: (patch) => set((state) => ({ ...state, ...patch })),
  setAutoEnqueueGuests: (enabled) => {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(AUTO_ENQUEUE_KEY, enabled ? '1' : '0');
      } catch { /* ignore */ }
    }
    set({ autoEnqueueGuests: enabled });
  },
}));
