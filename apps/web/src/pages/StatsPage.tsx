import { useEffect, useState } from 'react';
import { ArrowUpRight, ChartBar, Flame, Play, ThumbsDown, ThumbsUp, VinylRecord, Waveform } from '@phosphor-icons/react';
import { api, type LibraryStatistics } from '../lib/api.ts';
import { DJ_LAB_STYLE_LABEL, METHOD_LABEL, fmtTotal, plural } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Cover } from '../components/common.tsx';
import { MusicPassport } from '../components/MusicPassport.tsx';
import { useT } from '../i18n/index.ts';

function formatStyleName(style: string): string {
  return DJ_LAB_STYLE_LABEL[style] ?? METHOD_LABEL[style] ?? style;
}

export function StatsPage() {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const tracks = useApp((s) => s.tracks);
  const [data, setData] = useState<LibraryStatistics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    setError(null);
    api.statistics()
      .then((res) => {
        setData(res);
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  if (loading && !data) {
    return (
      <div className="main-inner stats-page">
        <h1 className="page-title">{tr('Статистика', 'Statistics')}</h1>
        <p className="muted" role="status">{tr('Собираем показатели прослушиваний и миксов…', 'Collecting listening and mix metrics…')}</p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="main-inner stats-page">
        <h1 className="page-title">{tr('Статистика', 'Statistics')}</h1>
        <p role="alert" className="muted">{error}</p>
        <button className="btn btn-secondary btn-sm" onClick={load}>{tr('Повторить', 'Retry')}</button>
      </div>
    );
  }

  if (!data) return null;

  const ratedTotal = (data.transitionStats?.ratedGood ?? 0) + (data.transitionStats?.ratedBad ?? 0);
  const approvalPct = ratedTotal > 0 ? Math.round((data.transitionStats.ratedGood / ratedTotal) * 100) : null;
  const maxBpmCount = Math.max(1, ...(data.bpmHistogram ?? []).map((b) => b.count));
  const daily = (data.dailyPlays ?? []).slice(-30);
  const maxDailyMs = Math.max(1, ...daily.map((d) => d.playedMs || d.plays));
  const sortedKeys = [...(data.keyDistribution ?? [])].sort((a, b) => b.count - a.count);

  return (
    <div className="main-inner stats-page">
      <div className="section-head" style={{ marginBottom: 8 }}>
        <div>
          <h1 className="page-title">{tr('Статистика', 'Statistics')}</h1>
          <p className="page-intro" style={{ marginTop: 8, marginBottom: 0 }}>
            {tr('Активность за 30 дней, распределение темпа и тональностей вашей медиатеки и рейтинг DJ-переходов.', '30-day activity, tempo and key distribution across your library, and DJ transition ratings.')}
          </p>
        </div>
        <a className="btn btn-ghost btn-sm" href="#/year-in-review?from=statistics">
          <VinylRecord size={16} /> {tr('Итоги года', 'Year in Review')} <ArrowUpRight size={14} />
        </a>
      </div>

      <MusicPassport />
      <section className="stats-kpis" aria-label={tr('Ключевые показатели', 'Key metrics')}>
        <div className="stats-kpi-card">
          <div className="caption dim">{tr('Прослушиваний', 'Plays')}</div>
          <div className="stats-kpi-val tnum">{data.plays.toLocaleString(isEn ? 'en-US' : 'ru-RU')}</div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">{tr('Время с музыкой', 'Listening time')}</div>
          <div className="stats-kpi-val tnum">{fmtTotal(Math.round(data.playedMs / 1000))}</div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">{tr('Серия дней', 'Day streak')}</div>
          <div className="stats-kpi-val tnum">
            <Flame size={22} weight="fill" style={{ verticalAlign: 'middle', marginRight: 4, color: 'var(--glow)' }} />
            {data.longestStreak} {isEn ? (Math.abs(data.longestStreak) === 1 ? 'day' : 'days') : plural(data.longestStreak, 'день', 'дня', 'дней')}
          </div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">{tr('Оценка переходов', 'Transition rating')}</div>
          <div className="stats-kpi-val tnum">
            {approvalPct !== null ? `${approvalPct}%` : `${data.transitionStats?.total ?? 0}`}
          </div>
          <div className="caption muted" style={{ marginTop: 4 }}>
            {approvalPct !== null
              ? `👍 ${data.transitionStats.ratedGood} · 👎 ${data.transitionStats.ratedBad}`
              : tr('Всего переходов', 'Total transitions')}
          </div>
        </div>
      </section>

      <div className="stats-grid">
        <section className="stats-card" aria-label={tr('Активность по дням', 'Daily activity')}>
          <div className="section-head" style={{ marginBottom: 0 }}>
            <h2 className="section-title" style={{ fontSize: 18 }}>
              <ChartBar size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {tr('Активность за 30 дней', '30-day activity')}
            </h2>
            <span className="caption dim">{daily.length} {tr('дн.', 'd')}</span>
          </div>
          {daily.length === 0 ? (
            <p className="small muted">{tr('Пока недостаточно данных о прослушиваниях.', 'Not enough playback history yet.')}</p>
          ) : (
            <div className="stats-daily-strip" role="img" aria-label={tr('График активности за 30 дней', '30-day activity chart')}>
              {daily.map((d) => {
                const v = d.playedMs || d.plays;
                const h = Math.max(6, Math.round((v / maxDailyMs) * 100));
                return (
                  <div
                    key={d.date}
                    className="stats-daily-cell"
                    style={{ height: `${h}%`, opacity: v > 0 ? 0.45 + 0.55 * (v / maxDailyMs) : 0.16 }}
                    title={`${d.date}: ${d.plays} ${tr('просл.', 'plays')}, ${fmtTotal(Math.round(d.playedMs / 1000))}`}
                  />
                );
              })}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label={tr('Гистограмма темпа', 'Tempo histogram')}>
          <div className="section-head" style={{ marginBottom: 0 }}>
            <h2 className="section-title" style={{ fontSize: 18 }}>
              <Waveform size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {tr('Распределение BPM', 'BPM distribution')}
            </h2>
          </div>
          {!data.bpmHistogram?.length ? (
            <p className="small muted">{tr('Запустите анализ треков, чтобы увидеть распределение темпа.', 'Run track analysis to view tempo distribution.')}</p>
          ) : (
            <div className="stats-bars">
              {data.bpmHistogram.map((bucket) => (
                <div key={bucket.label} className="stats-bar-col" title={`${bucket.label} BPM: ${bucket.count}`}>
                  <span className="caption tnum muted">{bucket.count}</span>
                  <div
                    className="stats-bar-fill"
                    style={{ height: `${Math.max(5, Math.round((bucket.count / maxBpmCount) * 76))}%` }}
                  />
                  <span className="caption dim" style={{ fontSize: 10 }}>{bucket.label}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label={tr('Топ треков', 'Top tracks')}>
          <h2 className="section-title" style={{ fontSize: 18 }}>{tr('Топ треков', 'Top tracks')}</h2>
          {!data.topTracks?.length ? (
            <p className="small muted">{tr('Включите любимую музыку — здесь появятся лидеры прослушиваний.', 'Play your favorite music to see your top tracks here.')}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.topTracks.slice(0, 8).map((item, idx) => {
                const trk = tracks.get(item.id);
                return (
                  <div key={item.id} className="dup-track-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span className="caption dim tnum" style={{ width: 18 }}>{idx + 1}</span>
                      <Cover url={item.coverUrl ?? trk?.coverUrl ?? null} seed={item.id} size={36} />
                      <div style={{ minWidth: 0 }}>
                        <div className="t-title ellipsis" style={{ fontSize: 13 }}>{item.title}</div>
                        <div className="caption muted ellipsis">{item.artist}</div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="caption tnum muted">{item.plays}</span>
                      {trk && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 30, height: 30 }}
                          aria-label={`${tr('Слушать', 'Play')} ${item.title}`}
                          onClick={() => void controller.playTracks([item.id], 0, { type: 'library', label: tr('Топ треков', 'Top tracks') })}
                        >
                          <Play size={14} weight="fill" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label={tr('Топ исполнителей', 'Top artists')}>
          <h2 className="section-title" style={{ fontSize: 18 }}>{tr('Топ исполнителей', 'Top artists')}</h2>
          {!data.topArtists?.length ? (
            <p className="small muted">{tr('Пока нет данных по исполнителям.', 'No artist data yet.')}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.topArtists.slice(0, 8).map((a, idx) => (
                <a
                  key={a.artist}
                  href={`#/artist/${encodeURIComponent(a.artist)}`}
                  className="dup-track-row"
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <span className="caption dim tnum" style={{ width: 18 }}>{idx + 1}</span>
                    <strong className="ellipsis" style={{ fontSize: 13 }}>{a.artist || tr('Неизвестный исполнитель', 'Unknown artist')}</strong>
                  </div>
                  <span className="caption tnum muted">{a.plays} {tr('просл.', 'plays')}</span>
                </a>
              ))}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label={tr('Тональности Camelot', 'Camelot keys')}>
          <h2 className="section-title" style={{ fontSize: 18 }}>{tr('Тональности Camelot', 'Camelot keys')}</h2>
          {!sortedKeys.length ? (
            <p className="small muted">{tr('Тональности появятся после анализа медиатеки.', 'Keys will appear once library analysis finishes.')}</p>
          ) : (
            <div className="camelot-badges">
              {sortedKeys.map((k) => (
                <span key={k.camelot} className="camelot-badge tnum">
                  <span style={{ color: 'var(--accent-soft)' }}>{k.camelot}</span>
                  <span className="dim">· {k.count}</span>
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label={tr('Рейтинг DJ-стилей', 'DJ style rankings')}>
          <h2 className="section-title" style={{ fontSize: 18 }}>{tr('Лидеры DJ-переходов', 'Top DJ transitions')}</h2>
          {!data.transitionStats?.topStyles?.length ? (
            <p className="small muted">{tr('Оценивайте переходы 👍 / 👎 — здесь появится статистика стилей.', 'Rate transitions 👍 / 👎 to see style stats here.')}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.transitionStats.topStyles.map((st) => (
                <div key={st.style} className="dup-track-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="t-title ellipsis" style={{ fontSize: 13 }}>{formatStyleName(st.style)}</div>
                    <div className="caption dim tnum">{tr('Переходов', 'Transitions')}: {st.count}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }} className="caption tnum">
                    <span style={{ color: 'var(--ok)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <ThumbsUp size={13} weight="fill" /> {st.good}
                    </span>
                    <span style={{ color: 'var(--danger)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <ThumbsDown size={13} weight="fill" /> {st.bad}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
