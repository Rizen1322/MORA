import { useEffect, useState } from 'react';
import { ArrowUpRight, ChartBar, Flame, Play, ThumbsDown, ThumbsUp, VinylRecord, Waveform } from '@phosphor-icons/react';
import { api, type LibraryStatistics } from '../lib/api.ts';
import { DJ_LAB_STYLE_LABEL, METHOD_LABEL, fmtTotal, plural } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Cover } from '../components/common.tsx';

function formatStyleName(style: string): string {
  return DJ_LAB_STYLE_LABEL[style] ?? METHOD_LABEL[style] ?? style;
}

export function StatsPage() {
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
        <h1 className="page-title">Статистика</h1>
        <p className="muted" role="status">Собираем показатели прослушиваний и миксов…</p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="main-inner stats-page">
        <h1 className="page-title">Статистика</h1>
        <p role="alert" className="muted">{error}</p>
        <button className="btn btn-secondary btn-sm" onClick={load}>Повторить</button>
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
          <h1 className="page-title">Статистика</h1>
          <p className="page-intro" style={{ marginTop: 8, marginBottom: 0 }}>
            Активность за 30 дней, распределение темпа и тональностей вашей медиатеки и рейтинг DJ-переходов.
          </p>
        </div>
        <a className="btn btn-ghost btn-sm" href="#/year-in-review?from=statistics">
          <VinylRecord size={16} /> Итоги года <ArrowUpRight size={14} />
        </a>
      </div>

      <section className="stats-kpis" aria-label="Ключевые показатели">
        <div className="stats-kpi-card">
          <div className="caption dim">Прослушиваний</div>
          <div className="stats-kpi-val tnum">{data.plays.toLocaleString('ru-RU')}</div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">Время с музыкой</div>
          <div className="stats-kpi-val tnum">{fmtTotal(Math.round(data.playedMs / 1000))}</div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">Серия дней</div>
          <div className="stats-kpi-val tnum">
            <Flame size={22} weight="fill" style={{ verticalAlign: 'middle', marginRight: 4, color: 'var(--glow)' }} />
            {data.longestStreak} {plural(data.longestStreak, 'день', 'дня', 'дней')}
          </div>
        </div>
        <div className="stats-kpi-card">
          <div className="caption dim">Оценка переходов</div>
          <div className="stats-kpi-val tnum">
            {approvalPct !== null ? `${approvalPct}%` : `${data.transitionStats?.total ?? 0}`}
          </div>
          <div className="caption muted" style={{ marginTop: 4 }}>
            {approvalPct !== null
              ? `👍 ${data.transitionStats.ratedGood} · 👎 ${data.transitionStats.ratedBad}`
              : 'Всего переходов'}
          </div>
        </div>
      </section>

      <div className="stats-grid">
        <section className="stats-card" aria-label="Активность по дням">
          <div className="section-head" style={{ marginBottom: 0 }}>
            <h2 className="section-title" style={{ fontSize: 18 }}>
              <ChartBar size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Активность за 30 дней
            </h2>
            <span className="caption dim">{daily.length} дн.</span>
          </div>
          {daily.length === 0 ? (
            <p className="small muted">Пока недостаточно данных о прослушиваниях.</p>
          ) : (
            <div className="stats-daily-strip" role="img" aria-label="График активности за 30 дней">
              {daily.map((d) => {
                const v = d.playedMs || d.plays;
                const h = Math.max(6, Math.round((v / maxDailyMs) * 100));
                return (
                  <div
                    key={d.date}
                    className="stats-daily-cell"
                    style={{ height: `${h}%`, opacity: v > 0 ? 0.45 + 0.55 * (v / maxDailyMs) : 0.16 }}
                    title={`${d.date}: ${d.plays} просл., ${fmtTotal(Math.round(d.playedMs / 1000))}`}
                  />
                );
              })}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label="Гистограмма темпа">
          <div className="section-head" style={{ marginBottom: 0 }}>
            <h2 className="section-title" style={{ fontSize: 18 }}>
              <Waveform size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Распределение BPM
            </h2>
          </div>
          {!data.bpmHistogram?.length ? (
            <p className="small muted">Запустите анализ треков, чтобы увидеть распределение темпа.</p>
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

        <section className="stats-card" aria-label="Топ треков">
          <h2 className="section-title" style={{ fontSize: 18 }}>Топ треков</h2>
          {!data.topTracks?.length ? (
            <p className="small muted">Включите любимую музыку — здесь появятся лидеры прослушиваний.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.topTracks.slice(0, 8).map((item, idx) => {
                const tr = tracks.get(item.id);
                return (
                  <div key={item.id} className="dup-track-row">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span className="caption dim tnum" style={{ width: 18 }}>{idx + 1}</span>
                      <Cover url={item.coverUrl ?? tr?.coverUrl ?? null} seed={item.id} size={36} />
                      <div style={{ minWidth: 0 }}>
                        <div className="t-title ellipsis" style={{ fontSize: 13 }}>{item.title}</div>
                        <div className="caption muted ellipsis">{item.artist}</div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="caption tnum muted">{item.plays}</span>
                      {tr && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 30, height: 30 }}
                          aria-label={`Слушать ${item.title}`}
                          onClick={() => void controller.playTracks([item.id], 0, { type: 'library', label: 'Топ треков' })}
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

        <section className="stats-card" aria-label="Топ исполнителей">
          <h2 className="section-title" style={{ fontSize: 18 }}>Топ исполнителей</h2>
          {!data.topArtists?.length ? (
            <p className="small muted">Пока нет данных по исполнителям.</p>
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
                    <strong className="ellipsis" style={{ fontSize: 13 }}>{a.artist || 'Неизвестный исполнитель'}</strong>
                  </div>
                  <span className="caption tnum muted">{a.plays} просл.</span>
                </a>
              ))}
            </div>
          )}
        </section>

        <section className="stats-card" aria-label="Тональности Camelot">
          <h2 className="section-title" style={{ fontSize: 18 }}>Тональности Camelot</h2>
          {!sortedKeys.length ? (
            <p className="small muted">Тональности появятся после анализа медиатеки.</p>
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

        <section className="stats-card" aria-label="Рейтинг DJ-стилей">
          <h2 className="section-title" style={{ fontSize: 18 }}>Лидеры DJ-переходов</h2>
          {!data.transitionStats?.topStyles?.length ? (
            <p className="small muted">Оценивайте переходы 👍 / 👎 — здесь появится статистика стилей.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.transitionStats.topStyles.map((st) => (
                <div key={st.style} className="dup-track-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="t-title ellipsis" style={{ fontSize: 13 }}>{formatStyleName(st.style)}</div>
                    <div className="caption dim tnum">Переходов: {st.count}</div>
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
