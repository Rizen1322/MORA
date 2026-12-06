import { useRef, useState } from 'react';
import {
  ArrowDown,
  Clock,
  Code,
  DownloadSimple,
  ListBullets,
  Pause,
  Play,
  Plus,
  Sparkle,
  Timer,
  Translate,
  Trash,
} from '@phosphor-icons/react';
import { api, type Lyrics, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { copyTimestampsFromOriginal, formatLrcStamp, romanizeLyrics, shiftLrcTimestamps } from '../lib/lyrics-sync.ts';
import { controller, useApp } from '../store/app.ts';
import { Modal } from './common.tsx';
import { useT } from '../i18n/index.ts';
import './LyricsEditor.css';

const stamp = formatLrcStamp;
const lineStamp = /^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/;
const timePattern = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const wordPattern = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;
const headerPattern = /^\s*\[[a-z]+:[^\]]*\]\s*$/i;
const seconds = (minutes: string, value: string) => Number(minutes) * 60 + Number(value.replace(':', '.'));
const firstTime = (line: string) => {
  const first = line.match(lineStamp)?.[0].matchAll(timePattern).next().value;
  return first ? seconds(first[1], first[2]) : null;
};

export function retimeLyricLine(line: string, time: number): string {
  const original = firstTime(line);
  if (original === null) return stamp(time) + line;
  const delta = time - original;
  return line.replace(lineStamp, prefix => prefix.replace(timePattern, (_, m, s) => stamp(seconds(m, s) + delta)))
    .replace(wordPattern, (_, m, s) => stamp(seconds(m, s) + delta, true));
}

const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');

const SOURCE_LANGUAGES: Record<string, [string, string]> = {
  auto: ['Авто (определить)', 'Auto-detect'],
  en: ['Английский', 'English'],
  ru: ['Русский', 'Russian'],
  ja: ['Японский', 'Japanese'],
  ko: ['Корейский', 'Korean'],
  es: ['Испанский', 'Spanish'],
  fr: ['Французский', 'French'],
  de: ['Немецкий', 'German'],
  it: ['Итальянский', 'Italian'],
  pt: ['Португальский', 'Portuguese'],
  uk: ['Украинский', 'Ukrainian'],
};

const TARGET_LANGUAGES: Record<string, [string, string]> = {
  ru: ['Русский', 'Russian'],
  en: ['Английский', 'English'],
  uk: ['Украинский', 'Ukrainian'],
  es: ['Испанский', 'Spanish'],
  fr: ['Французский', 'French'],
  de: ['Немецкий', 'German'],
  it: ['Итальянский', 'Italian'],
  pt: ['Португальский', 'Portuguese'],
  ko: ['Корейский', 'Korean'],
  ja: ['Японский', 'Japanese'],
};

const localTranslator = (globalThis as typeof globalThis & { Translator?: {
  create(options: { sourceLanguage: string; targetLanguage: string; signal: AbortSignal }): Promise<{
    translate(text: string, options: { signal: AbortSignal }): Promise<string>;
    destroy(): void;
  }>;
} }).Translator;

export function lyricText(data?: Lyrics): string {
  if (data?.lrc) return data.lrc;
  const lines = data?.wordLines?.length ? data.wordLines : data?.lines;
  return lines?.length ? lines.map(line => {
    const ordered = line.words?.every((word, index, words) => index === 0 || word.t >= words[index - 1].end);
    const words = ordered && line.words?.length && line.words.map(word => word.text).join('').trim() === line.text.trim()
      ? line.words.map(word => stamp(word.t, true) + word.text + stamp(word.end, true)).join('')
      : line.text;
    return stamp(line.t) + words;
  }).join('\n') : data?.plain ?? '';
}

function LyricTransport() {
  const { tr } = useT();
  const second = useApp(state => Math.floor(state.player.position));
  const playing = useApp(state => state.player.status === 'playing' || state.player.status === 'buffering');
  const seek = (delta: number) => {
    const { position, duration } = controller.state;
    controller.seek(Math.max(0, Math.min(duration, position + delta)));
  };
  const length = useApp(state => Math.floor(state.player.duration));
  return <div className="lyrics-editor-transport" role="group" aria-label={tr('Прослушивание для разметки', 'Preview playback for timing')}>
    <button className="btn btn-ghost btn-sm" aria-label={tr('Назад на 5 секунд', 'Back 5 seconds')} onClick={() => seek(-5)}>−5 с</button>
    <button className="btn btn-secondary btn-sm" onClick={() => controller.toggle()}>
      {playing ? <Pause size={15} weight="fill" /> : <Play size={15} weight="fill" />}{playing ? tr('Пауза', 'Pause') : tr('Слушать', 'Play')}
    </button>
    <button className="btn btn-ghost btn-sm" aria-label={tr('Вперёд на 5 секунд', 'Forward 5 seconds')} onClick={() => seek(5)}>+5 с</button>
    <span className="tnum"><strong>{fmtTime(second)}</strong><small> / {fmtTime(length)}</small></span>
  </div>;
}

export function LyricsEditor({ track, data, onSave, onClose }: {
  track: Track; data?: Lyrics; onSave: (lyrics: Lyrics) => void; onClose: () => void;
}) {
  const { tr, language: uiLang } = useT();
  const isEn = uiLang === 'en';
  const position = useApp(state => state.player.position);
  const [text, setText] = useState(() => lyricText(data));
  const [translation, setTranslation] = useState(data?.translation ?? '');
  const [romanized, setRomanized] = useState(data?.romanized ?? '');
  const [target, setTarget] = useState<'library' | 'sidecar' | 'tags'>('library');
  const [busy, setBusy] = useState(false);
  const [language, setLanguage] = useState({ source: 'auto', target: isEn ? 'en' : 'ru' });
  const [translating, setTranslating] = useState(false);
  const [message, setMessage] = useState('');
  const [view, setView] = useState<'lines' | 'lrc' | 'translation'>('lines');
  const input = useRef<HTMLTextAreaElement>(null);
  const lineList = useRef<HTMLDivElement>(null);

  const rows = text.split(/\r?\n/);
  const fileOffset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(text)?.[1] ?? 0) / 1000;
  const offset = fileOffset + (data?.offsetMs ?? 0) / 1000;
  const playTime = () => Math.max(0, controller.state.position + offset);

  const nowSeconds = position + offset;
  let activeRowIndex = -1;
  rows.forEach((row, idx) => {
    const t = firstTime(row);
    if (t !== null && t <= nowSeconds) activeRowIndex = idx;
  });

  const updateLine = (index: number, fn: (line: string) => string) => {
    setText(value => value.split(/\r?\n/).map((line, at) => at === index ? fn(line) : line).join('\n'));
  };

  const stampAndAdvance = (index: number) => {
    const time = playTime();
    updateLine(index, old => retimeLyricLine(old, time));
    const nextIndex = index + 1;
    requestAnimationFrame(() => {
      const nextInput = lineList.current?.querySelector<HTMLInputElement>(`[data-lyric-row="${nextIndex}"]`);
      if (nextInput) {
        nextInput.focus();
        nextInput.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const addLine = () => {
    const index = text ? rows.length : 0;
    setText(value => value ? value + '\n' : value);
    requestAnimationFrame(() => lineList.current?.querySelector<HTMLInputElement>(`[data-lyric-row="${index}"]`)?.focus());
  };

  const openRawLine = (index: number) => {
    const start = rows.slice(0, index).reduce((total, row) => total + row.length + (text.includes('\r\n') ? 2 : 1), 0);
    setView('lrc');
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start, start + rows[index].length); });
  };

  const addStamp = () => {
    const selection = input.current?.selectionStart ?? 0;
    const start = selection > 0 ? text.lastIndexOf('\n', selection - 1) + 1 : 0;
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? text.length : end);
    const updated = retimeLyricLine(line, playTime());
    setText(text.slice(0, start) + updated + text.slice(end === -1 ? text.length : end));
    const caret = start + (updated.match(lineStamp)?.[0].length ?? 0);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret); });
  };

  const addWordStamp = () => {
    const position = input.current?.selectionStart ?? 0;
    const marker = stamp(playTime(), true);
    setText(text.slice(0, position) + marker + text.slice(position));
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(position + marker.length, position + marker.length); });
  };

  const shiftAll = (deltaSec: number) => {
    setText(v => shiftLrcTimestamps(v, deltaSec));
    if (lineStamp.test(translation)) setTranslation(v => shiftLrcTimestamps(v, deltaSec));
    if (lineStamp.test(romanized)) setRomanized(v => shiftLrcTimestamps(v, deltaSec));
    setMessage(tr(`Все метки сдвинуты на ${deltaSec > 0 ? '+' : ''}${deltaSec} с`, `Shifted all timestamps by ${deltaSec > 0 ? '+' : ''}${deltaSec}s`));
  };

  const autoSync = () => {
    const anchors = data?.wordLines?.length ? data.wordLines : data?.lines ?? [];
    let cursor = 0, matched = 0;
    setText(text.split('\n').map(line => {
      if (!line.trim() || headerPattern.test(line)) return line;
      if (lineStamp.test(line)) {
        const key = normalized(line.replace(lineStamp, '').replace(wordPattern, ''));
        const existing = anchors.findIndex((ref, index) => index >= cursor && normalized(ref.text) === key);
        if (existing >= 0) cursor = existing + 1;
        return line;
      }
      const key = normalized(line);
      const at = anchors.findIndex((ref, index) => index >= cursor && normalized(ref.text) === key);
      if (at < 0) return line;
      cursor = at + 1; matched++;
      return stamp(anchors[at].t + fileOffset) + line;
    }).join('\n'));
    setMessage(matched ? tr(`Расставлено меток: ${matched}`, `Matched timestamps: ${matched}`) : tr('Совпадающие строки с таймингом не найдены', 'No matching timed lines found'));
  };

  const translate = async () => {
    if (!text.trim()) return;
    setTranslating(true);
    setMessage(tr('Переводим текст с сохранением таймингов…', 'Translating lyrics with timestamps…'));
    const signal = AbortSignal.timeout(45_000);
    try {
      const res = await api.translateLyrics(text, language.target, language.source, signal);
      setTranslation(res.translated);
      const synced = lineStamp.test(res.translated);
      setMessage(
        synced
          ? tr('Готово! Перевод синхронизирован (word-sync активен). Не забудьте сохранить.', 'Done! Translation is synced (word-sync enabled). Save to apply.')
          : tr('Перевод готов. Добавьте тайминги или сохраните.', 'Translation is ready. Save to apply.'),
      );
    } catch (serverError) {
      // Offline fallback to Chrome's built-in on-device Translator when available.
      if (localTranslator && language.source !== 'auto' && language.source !== language.target) {
        try {
          const translator = await localTranslator.create({ sourceLanguage: language.source, targetLanguage: language.target, signal });
          try {
            const plain = text.replace(/^(?:\[[a-z]+:[^\]]*\])\s*$/gim, '')
              .replace(/^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/gm, '')
              .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
            if (!plain) throw new Error('В тексте остались только метки');
            const translatedPlain = await translator.translate(plain, { signal });
            setTranslation(copyTimestampsFromOriginal(text, translatedPlain));
            setMessage(tr('Переведено локально с сохранением таймингов.', 'Translated offline with timestamps preserved.'));
            return;
          } finally { translator.destroy(); }
        } catch { /* show original error below */ }
      }
      setMessage((serverError as Error).message || tr('Не удалось выполнить автоматический перевод', 'Automatic translation failed'));
    } finally {
      setTranslating(false);
    }
  };

  const handleRomanize = () => {
    const out = romanizeLyrics(text);
    setRomanized(out);
    setMessage(
      lineStamp.test(out)
        ? tr('Романизация с таймингами готова (поддерживаются кириллица, японский, корейский, греческий).', 'Synced romanization ready (supports Cyrillic, Japanese Kana, Korean Hangul, Greek).')
        : tr('Романизация готова.', 'Romanization ready.'),
    );
  };

  const save = async () => {
    setBusy(true); setMessage('');
    try { onSave(await api.saveLyrics(track.id, { text, translation, romanized, target })); }
    catch (error) { setMessage((error as Error).message); }
    finally { setBusy(false); }
  };

  const download = () => {
    const href = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = href; link.download = `${track.title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').slice(0, 100)}.lrc`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  };

  const translationSynced = lineStamp.test(translation) || (!!translation.trim() && lineStamp.test(text));
  const romanizedSynced = lineStamp.test(romanized) || (!!romanized.trim() && lineStamp.test(text));

  const views = [
    ['lines', tr('Строки', 'Lines'), ListBullets],
    ['lrc', tr('Исходный LRC', 'Raw LRC'), Code],
    ['translation', tr('Перевод и романизация', 'Translate & Romanize'), Translate],
  ] as const;

  return <Modal className="lyrics-editor" title={tr('Редактор текста', 'Lyrics editor')} onClose={() => { if (!busy) onClose(); }} actions={<div className="lyrics-editor-footer">
    <label className="lyrics-editor-destination"><span>{tr('Сохранить в', 'Save to')}</span><select className="select" value={target} onChange={event => setTarget(event.target.value as typeof target)}>
      <option value="library">{tr('Медиатеку', 'Library')}</option>
      {track.provider === 'local' && <option value="sidecar">{tr('Файл .lrc рядом с аудио', '.lrc sidecar file')}</option>}
      {track.writableTags && <option value="tags">{tr('Теги аудиофайла', 'Audio file tags')}</option>}
    </select></label>
    <div className="lyrics-editor-controls">
      <button className="btn btn-ghost" onClick={onClose} disabled={busy}>{tr('Отмена', 'Cancel')}</button>
      <button className="btn btn-secondary" onClick={download} disabled={!text.trim()}><DownloadSimple size={16} /> {tr('Скачать LRC', 'Download LRC')}</button>
      <button className="btn btn-primary" onClick={() => void save()} disabled={busy || !text.trim()}>{busy ? tr('Сохраняем…', 'Saving…') : tr('Сохранить', 'Save')}</button>
    </div>
  </div>}>
    <div className="lyrics-editor-context"><p className="ellipsis">{track.title}<span>{track.artist ? ` · ${track.artist}` : ''}</span></p><LyricTransport /></div>
    <div className="lyrics-editor-views" aria-label={tr('Режим редактора', 'Editor view')}>
      {views.map(([key, label, Icon]) => <button key={key} type="button" aria-pressed={view === key} onClick={() => { setView(key); setMessage(''); }}>
        <Icon size={16} /> {label}
      </button>)}
    </div>
    {view === 'lines' && <>
      <p className="lyrics-editor-help">
        {tr('«Отметить» ставит время у строки; стрелка «Отметить и далее» (или F2) сразу переходит к следующей строке для быстрой разметки на слух.', '“Stamp” sets playback time on the row; the arrow button (or F2) stamps and jumps straight to the next line.')}
      </p>
      <div className="lyrics-editor-list" ref={lineList}>
        {rows.map((line, index) => {
          if (headerPattern.test(line)) return null;
          const time = firstTime(line);
          const body = line.replace(lineStamp, '');
          const visible = body.replace(wordPattern, '');
          const wordTimed = body !== visible;
          const isNow = index === activeRowIndex;
          return <div className={`lyrics-editor-row ${isNow ? 'is-now' : ''}`} key={index}>
            {time === null ? <span className="lyrics-editor-time muted">—</span> : <button className="lyrics-editor-time" type="button"
              onClick={() => controller.seek(Math.max(0, time - offset))} title={tr('Перейти к строке', 'Seek to line')}
              aria-label={`${tr('Перейти к строке', 'Seek to line')} ${index + 1}`}>{stamp(time).slice(1, -1)}</button>}
            <input className="input" type="text" data-lyric-row={index} aria-label={`${tr('Строка', 'Line')} ${index + 1}`}
              value={visible} readOnly={wordTimed} placeholder={tr('Введите строку песни', 'Enter lyric line')}
              onKeyDown={(e) => {
                if (e.key === 'F2' || (e.altKey && e.key === 'Enter')) {
                  e.preventDefault();
                  stampAndAdvance(index);
                }
              }}
              onChange={event => updateLine(index, old => (old.match(lineStamp)?.[0] ?? '') + event.target.value)} />
            {wordTimed && <button className="icon-btn" type="button" title={tr('Пословные метки в LRC', 'Word timestamps in LRC')} aria-label={`${tr('Открыть пословные метки строки', 'Open word timestamps')} ${index + 1}`}
              onClick={() => openRawLine(index)}><Code size={17} /></button>}
            <button type="button" className="btn btn-secondary btn-sm lyrics-mark" onClick={() => updateLine(index, old => retimeLyricLine(old, playTime()))}
              title={tr('Поставить текущее время', 'Set current timestamp')}><Clock size={16} /> <span>{tr('Отметить', 'Stamp')}</span></button>
            <button type="button" className="icon-btn" onClick={() => stampAndAdvance(index)}
              title={tr('Отметить и к следующей (F2)', 'Stamp & next line (F2)')} aria-label={tr('Отметить и перейти к следующей строке', 'Stamp and jump to next line')}>
              <ArrowDown size={15} />
            </button>
            <button type="button" className="icon-btn" aria-label={`${tr('Удалить строку', 'Delete line')} ${index + 1}`} onClick={() =>
              setText(value => value.split(/\r?\n/).filter((_, at) => at !== index).join('\n'))}><Trash size={16} /></button>
          </div>;
        })}
      </div>
      <div className="lyrics-editor-controls">
        <button className="btn btn-ghost btn-sm" type="button" onClick={addLine}><Plus size={16} /> {tr('Добавить строку', 'Add line')}</button>
        <button className="btn btn-secondary btn-sm" type="button" onClick={autoSync}>{tr('Подставить известные метки', 'Match known timings')}</button>
        <div className="lyrics-editor-shift" role="group" aria-label={tr('Сдвиг всех меток', 'Shift all timestamps')}>
          <Timer size={15} />
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => shiftAll(-0.5)}>−0.5с</button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => shiftAll(-0.25)}>−0.25с</button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => shiftAll(0.25)}>+0.25с</button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => shiftAll(0.5)}>+0.5с</button>
        </div>
      </div>
    </>}
    {view === 'lrc' && <>
      <label className="field"><span>{tr('Текст с метками LRC', 'LRC text')}</span><textarea className="input lyrics-editor-input lyrics-editor-raw" rows={10} ref={input}
        spellCheck={false} value={text} onChange={event => setText(event.target.value)} /></label>
      <div className="lyrics-editor-controls">
        <button className="btn btn-secondary btn-sm" type="button" onClick={addStamp}>{tr('Отметить строку', 'Stamp line')}</button>
        <button className="btn btn-secondary btn-sm" type="button" onClick={addWordStamp} title={tr('Поставьте метки до и после слова', 'Place timestamps before and after a word')}>{tr('Метка слова', 'Word stamp')}</button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={autoSync}>{tr('Подставить известные метки', 'Match known timings')}</button>
      </div>
    </>}
    {view === 'translation' && <div className="lyrics-editor-translation">
      <div className="lyrics-editor-translate-bar">
        <select className="select" aria-label={tr('Язык оригинала', 'Source language')} value={language.source} onChange={event => setLanguage({ ...language, source: event.target.value })}>
          {Object.entries(SOURCE_LANGUAGES).map(([code, [ru, en]]) => <option key={code} value={code}>{isEn ? en : ru}</option>)}
        </select>
        <span className="muted">→</span>
        <select className="select" aria-label={tr('Язык перевода', 'Target language')} value={language.target} onChange={event => setLanguage({ ...language, target: event.target.value })}>
          {Object.entries(TARGET_LANGUAGES).map(([code, [ru, en]]) => <option key={code} value={code}>{isEn ? en : ru}</option>)}
        </select>
        <button className="btn btn-primary btn-sm" type="button" disabled={translating || !text.trim() || language.source === language.target}
          onClick={() => void translate()}>
          <Sparkle size={15} weight="fill" /> {translating ? tr('Переводим…', 'Translating…') : tr('Перевести с таймингом', 'Auto-translate (synced)')}
        </button>
      </div>

      <label className="field">
        <div className="lyrics-editor-field-head">
          <span>{tr('Перевод (с LRC-таймингом для word-sync)', 'Translation (with LRC timing for word-sync)')}</span>
          <div className="lyrics-editor-field-actions">
            {translation.trim() && (
              <span className={`lyrics-sync-pill ${translationSynced ? 'synced' : ''}`}>
                {translationSynced ? tr('Word-sync активен', 'Word-sync ready') : tr('Без таймингов', 'No timing')}
              </span>
            )}
            {translation.trim() && !lineStamp.test(translation) && lineStamp.test(text) && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                setTranslation(copyTimestampsFromOriginal(text, translation));
                setMessage(tr('Тайминги скопированы из оригинала', 'Copied timestamps from original'));
              }}>
                {tr('Копировать тайминги', 'Sync from original')}
              </button>
            )}
          </div>
        </div>
        <textarea className="input lyrics-editor-input lyrics-editor-raw" rows={5} value={translation}
          placeholder={tr('Нажмите «Перевести с таймингом» выше или вставьте свой перевод', 'Click “Auto-translate (synced)” above or paste your translation')}
          onChange={event => setTranslation(event.target.value)} />
      </label>

      <label className="field">
        <div className="lyrics-editor-field-head">
          <span>{tr('Романизация / транслит', 'Romanized / transliteration')}</span>
          <div className="lyrics-editor-field-actions">
            {romanized.trim() && (
              <span className={`lyrics-sync-pill ${romanizedSynced ? 'synced' : ''}`}>
                {romanizedSynced ? tr('Word-sync активен', 'Word-sync ready') : tr('Без таймингов', 'No timing')}
              </span>
            )}
            {romanized.trim() && !lineStamp.test(romanized) && lineStamp.test(text) && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                setRomanized(copyTimestampsFromOriginal(text, romanized));
                setMessage(tr('Тайминги скопированы из оригинала', 'Copied timestamps from original'));
              }}>
                {tr('Копировать тайминги', 'Sync from original')}
              </button>
            )}
          </div>
        </div>
        <textarea className="input lyrics-editor-input lyrics-editor-raw" rows={5} value={romanized}
          placeholder={tr('Нажмите «Романизировать с таймингом» ниже (поддерживаются RU, JP, KR, EL)', 'Click “Auto-romanize (synced)” below (supports RU, JP, KR, EL)')}
          onChange={event => setRomanized(event.target.value)} />
      </label>

      <div className="lyrics-editor-controls">
        <button className="btn btn-secondary btn-sm" type="button" disabled={!text.trim()} onClick={handleRomanize}>
          <Translate size={15} /> {tr('Романизировать с таймингом', 'Auto-romanize (synced)')}
        </button>
      </div>
    </div>}
    {message && <p role="status" className="lyrics-editor-status">{message}</p>}
  </Modal>;
}
