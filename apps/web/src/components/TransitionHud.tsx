import { useEffect, useRef, useState } from 'react';
import { CaretDown, Sparkle, ThumbsDown, ThumbsUp, X } from '@phosphor-icons/react';
import type { TransitionPlan } from '@automix/core';
import type { PlayerSnapshot } from '../audio/controller.ts';
import { api, type DjStyleInfo } from '../lib/api.ts';
import { DJ_LAB_STYLE_LABEL, methodShort } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';

let cachedStyles: DjStyleInfo[] | null = null;
let stylesPromise: Promise<DjStyleInfo[]> | null = null;

function fallbackStyles(): DjStyleInfo[] {
  return Object.entries(DJ_LAB_STYLE_LABEL).map(([id, name]) => ({
    id,
    category: 'club',
    name,
    description: name,
  }));
}

export async function loadDjStyles(): Promise<DjStyleInfo[]> {
  if (cachedStyles) return cachedStyles;
  if (!stylesPromise) {
    stylesPromise = api.djStyles()
      .then((res) => {
        cachedStyles = res.styles?.length ? res.styles : fallbackStyles();
        return cachedStyles;
      })
      .catch(() => fallbackStyles())
      .finally(() => {
        stylesPromise = null;
      });
  }
  return stylesPromise;
}

/** Derives concise Russian DSP badges from a TransitionPlan's lanes & effects. */
export function extractDspBadges(plan: TransitionPlan): string[] {
  const badges: string[] = [];
  const lanes = new Set(plan.automation.map((l) => l.lane as string));
  if (plan.vocalA || plan.vocalB) badges.push('Вокал-стемы');
  if (lanes.has('low') || lanes.has('bass')) badges.push('Бас-свап');
  if (lanes.has('hpf') || lanes.has('lpf') || lanes.has('filter')) badges.push('Фильтр');
  if (plan.echo || plan.voiceEcho || lanes.has('echo') || lanes.has('voiceEcho')) badges.push('Эхо');
  if (plan.reverb || lanes.has('reverb')) badges.push('Реверб');
  if (plan.loopA || plan.loopB) badges.push('Луп');
  if (plan.tapeStopA) badges.push('Стоп ленты');
  if (plan.backspinA) badges.push('Бэкспин');
  if (plan.djDsp?.sidechainDuckA) badges.push('Сайдчейн');
  if (plan.djDsp?.gaterA) badges.push('Гейтер');
  if (plan.djDsp?.riser) badges.push('Райзер');
  return badges.slice(0, 4);
}

/** Live Transition Moment HUD pill shown while two tracks are actively mixing. */
export function TransitionMomentHud({
  transition,
  compact = false,
}: {
  transition: NonNullable<PlayerSnapshot['transition']>;
  compact?: boolean;
}) {
  if (!transition.active) return null;
  const badges = extractDspBadges(transition.plan);
  const pct = Math.max(0, Math.min(100, Math.round(transition.progress * 100)));
  return (
    <div className={`transition-hud ${compact ? 'compact' : ''}`} role="status" aria-live="polite">
      <span className="mix-bars" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
      <span>{methodShort(transition.plan)}</span>
      {!compact && badges.length > 0 && (
        <span className="transition-hud-badges">
          {badges.map((b) => (
            <span key={b} className="transition-hud-badge">{b}</span>
          ))}
        </span>
      )}
      <span className="transition-hud-bar" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

/** Sleek 10-second floating 1-click transition rating chip after a completed transition. */
export function TransitionRatingChip() {
  const last = useApp((s) => s.player.lastTransition);
  const toast = useApp((s) => s.toast);
  const [dismissedId, setDismissedId] = useState<number | null>(null);
  const [ratedId, setRatedId] = useState<number | null>(null);
  const [visibleId, setVisibleId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const logId = last?.logId;
  const unrated = !!logId && !last?.rating && ratedId !== logId && dismissedId !== logId;

  useEffect(() => {
    if (!unrated || !logId) {
      setVisibleId(null);
      return;
    }
    setVisibleId(logId);
    const timer = setTimeout(() => {
      setDismissedId((prev) => (prev === logId ? prev : logId));
      setVisibleId(null);
    }, 10_000);
    return () => clearTimeout(timer);
  }, [logId, unrated]);

  if (!last || !logId || visibleId !== logId || !unrated) return null;

  const styleName = methodShort(last.plan);
  const rate = async (verdict: 'good' | 'bad') => {
    if (busy) return;
    setBusy(true);
    try {
      await controller.rateTransition(logId, verdict);
      setRatedId(logId);
      setVisibleId(null);
      toast(verdict === 'good' ? 'Оценка перехода сохранена 👍' : 'Отмечено: учтём в будущих миксах', 'info');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rating-chip-wrap" role="region" aria-label="Оценка выполненного перехода">
      <div className="rating-chip">
        <span>«{styleName}»</span>
        <button
          type="button"
          className="icon-btn"
          disabled={busy}
          aria-label="Переход понравился"
          title="Отличный переход"
          onClick={() => void rate('good')}
        >
          <ThumbsUp size={15} weight="fill" />
        </button>
        <button
          type="button"
          className="icon-btn"
          disabled={busy}
          aria-label="Переход не понравился"
          title="Плохой переход"
          onClick={() => void rate('bad')}
        >
          <ThumbsDown size={15} weight="fill" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Закрыть подсказку оценки"
          onClick={() => {
            setDismissedId(logId);
            setVisibleId(null);
          }}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

/** Interactive popover allowing the listener to override the upcoming DJ style. */
export function NextStylePicker({
  plan,
  label,
}: {
  plan: TransitionPlan;
  label: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [styles, setStyles] = useState<DjStyleInfo[]>(() => cachedStyles ?? fallbackStyles());
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const toast = useApp((s) => s.toast);
  const disabledStyles = useApp((s) => s.settings?.automix.disabledDjStyles);
  const currentStyle = (plan.debug?.djLab as { style?: string } | undefined)?.style;

  useEffect(() => {
    if (!open) return;
    void loadDjStyles().then(setStyles);
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const disabledSet = new Set(disabledStyles);
  const available = styles.filter((s) => !disabledSet.has(s.id));

  const choose = async (style: DjStyleInfo) => {
    setBusy(true);
    setOpen(false);
    try {
      await controller.overrideNextStyle(style.id);
      const applied = controller.state.nextPlan;
      const appliedStyle = (applied?.debug?.djLab as { style?: string } | undefined)?.style;
      if (appliedStyle === style.id) {
        toast(`Следующий переход: ${style.name}`, 'info');
      } else if (controller.state.nextPending.length > 0) {
        toast(`Стиль «${style.name}» применится после анализа треков`, 'info');
      } else if (applied) {
        toast(`Стиль «${style.name}» не подходит для этой пары — оставлен «${methodShort(applied)}»`, 'info');
      } else {
        toast(`Следующий переход: ${style.name}`, 'info');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="automix-status-wrap" ref={wrapRef} onKeyDown={(event) => {
      if (!open || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      wrapRef.current?.querySelector('button')?.focus();
    }}>
      <button
        type="button"
        className="automix-pill automix-pill-btn"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={busy}
        title="Нажмите, чтобы выбрать другой DJ-стиль для следующего перехода"
        onClick={() => setOpen((v) => !v)}
      >
        {label}
        <CaretDown size={11} aria-hidden="true" />
      </button>
      {open && (
        <div className="style-picker-popover" role="listbox" aria-label="Выбор DJ-стиля следующего перехода">
          <div className="style-picker-head">
            <Sparkle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Стиль следующего перехода
          </div>
          {available.map((st) => (
            <button
              key={st.id}
              type="button"
              role="option"
              aria-selected={currentStyle === st.id}
              className={`style-picker-item ${currentStyle === st.id ? 'active' : ''}`}
              onClick={() => void choose(st)}
            >
              <strong>{st.name}</strong>
              <span>{st.description}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
