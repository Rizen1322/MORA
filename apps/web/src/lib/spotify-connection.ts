import { useEffect } from 'react';
import { create } from 'zustand';
import { api, type SpotifyStatus } from './api.ts';
import { desktop } from './desktop.ts';

export const useSpotifyConnection = create<{
  status?: SpotifyStatus;
  error?: string;
}>(() => ({}));

export const useSpotifyConnected = () => useSpotifyConnection(state => state.status?.connected === true);

let revision = 0;

export async function refreshSpotifyConnection(): Promise<void> {
  if (!desktop?.openSpotifyUrl) return;
  const request = ++revision;
  try {
    const status = await api.spotifyStatus();
    if (request === revision) useSpotifyConnection.setState({ status, error: undefined });
  } catch (error) {
    if (request === revision) useSpotifyConnection.setState(({ status }) => ({
      status: status?.pending ? status : undefined,
      error: (error as Error).message,
    }));
  }
}

export function clearSpotifyConnection(): void {
  revision++;
  const { status } = useSpotifyConnection.getState();
  useSpotifyConnection.setState({
    status: status && { ...status, connected: false, pending: false, error: null },
    error: undefined,
  });
}

export function useWatchSpotifyConnection(): void {
  const pending = useSpotifyConnection(state => state.status?.pending);
  useEffect(() => {
    if (!desktop?.openSpotifyUrl) return;
    const update = () => { void refreshSpotifyConnection(); };
    update();
    window.addEventListener('focus', update);
    return () => window.removeEventListener('focus', update);
  }, []);
  useEffect(() => {
    if (!pending) return;
    let active = true;
    let timer: number;
    const poll = async () => {
      await refreshSpotifyConnection();
      if (active) timer = window.setTimeout(poll, 1200);
    };
    timer = window.setTimeout(poll, 1200);
    return () => { active = false; clearTimeout(timer); };
  }, [pending]);
}
