import { useCallback, useEffect, useRef, useState } from 'react';
import { MagnifyingGlass, SpinnerGap } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import type { Track } from '../lib/api.ts';
import { useApp } from '../store/app.ts';
import { Cover, Modal, Switch } from './common.tsx';

/** MusicBrainz / YT Music recording candidate as returned by GET /api/tracks/:id/autotag. */
export interface AutoTagCandidate {
  id: string;
  source?: 'musicbrainz' | 'ytmusic';
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  year?: number;
  trackNo?: number;
  discNo?: number;
  score: number;
  releaseId?: string;
  coverUrl?: string;
}

interface ApplyResponse {
  track: Track | null;
  warning: string | null;
  coverWarning: string | null;
  provenance: { candidateId: string; appliedAt: number };
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const raw = await res.text();
  let data: unknown = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? `Ошибка сервера (${res.status})`);
  return data as T;
}

function searchCandidates(trackId: string, query: string, signal?: AbortSignal): Promise<{ candidates: AutoTagCandidate[] }> {
  const suffix = query ? `?q=${encodeURIComponent(query)}` : '';
  return jsonRequest(`/api/tracks/${encodeURIComponent(trackId)}/autotag${suffix}`, { signal });
}

function applyCandidate(trackId: string, candidate: AutoTagCandidate, writeFile: boolean): Promise<ApplyResponse> {
  return jsonRequest(`/api/tracks/${encodeURIComponent(trackId)}/autotag/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidate, writeFile }),
  });
}

/**
 * MusicBrainz metadata lookup for one track. The library row is always updated;
 * for a local file with writable tags the audio file can be rewritten too.
 */
export function AutoTagModal({ track, onClose }: { track: Track; onClose: () => void }) {
  const { t } = useT();
  const toast = useApp((s) => s.toast);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AutoTagCandidate[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const [coverWarning, setCoverWarning] = useState<string | null>(null);
  const [writeFile, setWriteFile] = useState(track.provider === 'local' && track.writableTags === true);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  const search = useCallback(
    async (override?: string) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setError(null);
      setResults(null);
      setCoverWarning(null);
      try {
        const response = await searchCandidates(track.id, override ?? '', controller.signal);
        if (!controller.signal.aborted) setResults(response.candidates);
      } catch (err) {
        if (!controller.signal.aborted) setError((err as Error).message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [track.id],
  );

  useEffect(() => {
    mounted.current = true;
    void search();
    return () => {
      mounted.current = false;
      request.current?.abort();
    };
  }, [search]);

  const apply = async (candidate: AutoTagCandidate) => {
    if (applying) return;
    setApplying(candidate.id);
    try {
      const result = await applyCandidate(track.id, candidate, writeFile);
      if (result.track) useApp.getState().upsertTrack(result.track);
      setApplied(candidate.id);
      setCoverWarning(result.coverWarning);
      if (result.coverWarning) toast(t('autotag.toastCoverWarning'), 'error');
      else if (result.warning) toast(t('autotag.toastLibraryOnly'), 'info');
      else toast(writeFile ? t('autotag.toastWritten') : t('autotag.toastUpdated'), 'success');
    } catch (err) {
      if (mounted.current) toast((err as Error).message, 'error');
    } finally {
      if (mounted.current) setApplying(null);
    }
  };

  return (
    <Modal
      title={t('autotag.title')}
      onClose={onClose}
      actions={
        <button className="btn btn-ghost" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void search(query.trim() || undefined);
        }}
        style={{ display: 'flex', gap: 8, alignItems: 'center' }}
      >
        <input
          className="input"
          value={query}
          maxLength={200}
          disabled={loading}
          placeholder={t('autotag.placeholder')}
          aria-label={t('autotag.ariaQuery')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className="btn btn-primary btn-sm" type="submit" disabled={loading}>
          <MagnifyingGlass size={16} /> {loading ? t('autotag.searching') : t('autotag.search')}
        </button>
      </form>
      <p className="caption dim" style={{ margin: '8px 0 0' }}>
        {t('autotag.hint')}
      </p>
      {track.provider === 'local' && (
        <div className="setting" style={{ marginTop: 6 }}>
          <div>
            <div style={{ fontWeight: 600 }}>{t('autotag.writeFileTitle')}</div>
            <div className="desc">
              {track.writableTags ? t('autotag.writeFileReady') : t('autotag.writeFileReadOnly')}
            </div>
          </div>
          <div className="setting-control">
            <Switch checked={writeFile} disabled={!track.writableTags} onChange={setWriteFile} label={t('autotag.writeFileTitle')} />
          </div>
        </div>
      )}
      {coverWarning && (
        <p className="small error-text" style={{ margin: '6px 0 0' }}>
          {coverWarning}
        </p>
      )}
      <div className="version-list" style={{ maxHeight: 340, marginTop: 10 }}>
        {loading && (
          <p className="muted small">
            <SpinnerGap size={16} className="spin" /> {t('autotag.loading')}
          </p>
        )}
        {!loading && error && <p className="small error-text">{error}</p>}
        {!loading && !error && results?.length === 0 && <p className="muted small">{t('autotag.empty')}</p>}
        {!loading &&
          !error &&
          results?.map((candidate) => (
            <div key={candidate.id} className={`version-card ${applied === candidate.id ? 'chosen' : ''}`}>
              <div className="version-card-main">
                <Cover url={candidate.coverUrl ?? null} seed={candidate.album || candidate.id} size={48} />
                <span className="version-card-text">
                  <strong className="ellipsis">{candidate.title}</strong>
                  <span className="muted small ellipsis">
                    {candidate.artist || t('autotag.unknownArtist')}
                    {candidate.album ? ` · ${candidate.album}` : ''}
                    {candidate.year ? ` · ${candidate.year}` : ''}
                    {candidate.trackNo ? ` · №${candidate.trackNo}` : ''}
                  </span>
                  <span className="caption dim">
                    {t('autotag.scoreMatch', {
                      source: candidate.source === 'ytmusic' ? 'YT Music' : 'MusicBrainz',
                      score: candidate.score,
                    })}
                  </span>
                </span>
              </div>
              <button className="btn btn-secondary btn-sm" disabled={!!applying} onClick={() => void apply(candidate)}>
                {applying === candidate.id ? t('autotag.applying') : applied === candidate.id ? t('autotag.applied') : t('autotag.apply')}
              </button>
            </div>
          ))}
      </div>
    </Modal>
  );
}
