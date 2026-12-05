import { useRef, useState } from 'react';
import { Clock, Code, DownloadSimple, ListBullets, Pause, Play, Plus, Translate, Trash } from '@phosphor-icons/react';
import { api, type Lyrics, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Modal } from './common.tsx';
import './LyricsEditor.css';

const stamp = (seconds: number, word = false) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const value = `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  return word ? `<${value}>` : `[${value}]`;
};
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
const cyrillic = Object.fromEntries([...('абвгдеёжзийклмнопрстуфхцчшщъыьэюя')].map((letter, index) =>
  [letter, 'a b v g d e yo zh z i y k l m n o p r s t u f kh ts ch sh shch  y  e yu ya'.split(' ')[index]]));
const languages = { en: 'Английский', ru: 'Русский', es: 'Испанский', fr: 'Французский', de: 'Немецкий',
  it: 'Итальянский', pt: 'Португальский', uk: 'Украинский', ko: 'Корейский', ja: 'Японский' };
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
  const second = useApp(state => Math.floor(state.player.position));
  const playing = useApp(state => state.player.status === 'playing' || state.player.status === 'buffering');
  const seek = (delta: number) => {
    const { position, duration } = controller.state;
    controller.seek(Math.max(0, Math.min(duration, position + delta)));
  };
  const length = useApp(state => Math.floor(state.player.duration));
  return <div className="lyrics-editor-transport" role="group" aria-label="Прослушивание для разметки">
    <button className="btn btn-ghost btn-sm" aria-label="Назад на 5 секунд" onClick={() => seek(-5)}>−5 с</button>
    <button className="btn btn-secondary btn-sm" onClick={() => controller.toggle()}>
      {playing ? <Pause size={15} weight="fill" /> : <Play size={15} weight="fill" />}{playing ? 'Пауза' : 'Слушать'}
    </button>
    <button className="btn btn-ghost btn-sm" aria-label="Вперёд на 5 секунд" onClick={() => seek(5)}>+5 с</button>
    <span className="tnum"><strong>{fmtTime(second)}</strong><small> / {fmtTime(length)}</small></span>
  </div>;
}

export function LyricsEditor({ track, data, onSave, onClose }: {
  track: Track; data?: Lyrics; onSave: (lyrics: Lyrics) => void; onClose: () => void;
}) {
  const [text, setText] = useState(() => lyricText(data));
  const [translation, setTranslation] = useState(data?.translation ?? '');
  const [romanized, setRomanized] = useState(data?.romanized ?? '');
  const [target, setTarget] = useState<'library' | 'sidecar' | 'tags'>('library');
  const [busy, setBusy] = useState(false);
  const [language, setLanguage] = useState({ source: 'en', target: 'ru' });
  const [translating, setTranslating] = useState(false);
  const [message, setMessage] = useState('');
  const [view, setView] = useState<'lines' | 'lrc' | 'translation'>('lines');
  const input = useRef<HTMLTextAreaElement>(null);
  const lineList = useRef<HTMLDivElement>(null);
  const rows = text.split(/\r?\n/);
  const fileOffset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(text)?.[1] ?? 0) / 1000;
  const offset = fileOffset + (data?.offsetMs ?? 0) / 1000;
  const playTime = () => Math.max(0, controller.state.position + offset);
  const updateLine = (index: number, fn: (line: string) => string) => {
    setText(value => value.split(/\r?\n/).map((line, at) => at === index ? fn(line) : line).join('\n'));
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
    setMessage(matched ? `Расставлено меток: ${matched}` : 'Совпадающие строки с таймингом не найдены');
  };
  const translate = async () => {
    if (!localTranslator) return;
    setTranslating(true); setMessage('Подготавливаем локальный перевод…');
    const signal = AbortSignal.timeout(90_000);
    try {
      const translator = await localTranslator.create({ sourceLanguage: language.source, targetLanguage: language.target, signal });
      try {
        const plain = text.replace(/^(?:\[[a-z]+:[^\]]*\])\s*$/gim, '')
          .replace(/^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/gm, '')
          .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
        if (!plain) throw new Error('В тексте остались только метки');
        setTranslation(await translator.translate(plain, { signal }));
        setMessage('Перевод готов. Его можно отредактировать перед сохранением.');
      } finally { translator.destroy(); }
    } catch (error) {
      setMessage((error as Error).name === 'TimeoutError' ? 'Перевод занял слишком много времени' : 'Локальный перевод для этой пары языков недоступен. Поле можно заполнить вручную.');
    } finally { setTranslating(false); }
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
  const views = [['lines', 'Строки', ListBullets], ['lrc', 'Исходный LRC', Code], ['translation', 'Перевод', Translate]] as const;
  return <Modal className="lyrics-editor" title="Редактор текста" onClose={() => { if (!busy) onClose(); }} actions={<div className="lyrics-editor-footer">
    <label className="lyrics-editor-destination"><span>Сохранить в</span><select className="select" value={target} onChange={event => setTarget(event.target.value as typeof target)}>
      <option value="library">Медиатеку</option>
      {track.provider === 'local' && <option value="sidecar">Файл .lrc рядом с аудио</option>}
      {track.writableTags && <option value="tags">Теги аудиофайла</option>}
    </select></label>
    <div className="lyrics-editor-controls">
      <button className="btn btn-ghost" onClick={onClose} disabled={busy}>Отмена</button>
      <button className="btn btn-secondary" onClick={download} disabled={!text.trim()}><DownloadSimple size={16} /> Скачать LRC</button>
      <button className="btn btn-primary" onClick={() => void save()} disabled={busy || !text.trim()}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
    </div>
  </div>}>
    <div className="lyrics-editor-context"><p className="ellipsis">{track.title}<span>{track.artist ? ` · ${track.artist}` : ''}</span></p><LyricTransport /></div>
    <div className="lyrics-editor-views" aria-label="Режим редактора">
      {views.map(([key, label, Icon]) => <button key={key} type="button" aria-pressed={view === key} onClick={() => { setView(key); setMessage(''); }}>
        <Icon size={16} /> {label}
      </button>)}
    </div>
    {view === 'lines' && <>
      <p className="lyrics-editor-help">«Отметить» ставит время воспроизведения у строки. Нажмите на метку, чтобы прослушать с этого места.</p>
      <div className="lyrics-editor-list" ref={lineList}>
        {rows.map((line, index) => {
          if (headerPattern.test(line)) return null;
          const time = firstTime(line);
          const body = line.replace(lineStamp, '');
          const visible = body.replace(wordPattern, '');
          const wordTimed = body !== visible;
          return <div className="lyrics-editor-row" key={index}>
            {time === null ? <span className="lyrics-editor-time muted">—</span> : <button className="lyrics-editor-time" type="button"
              onClick={() => controller.seek(Math.max(0, time - offset))} title="Перейти к строке"
              aria-label={`Перейти к строке ${index + 1}, ${stamp(time).slice(1, -1)}`}>{stamp(time).slice(1, -1)}</button>}
            <input className="input" type="text" data-lyric-row={index} aria-label={`Строка ${index + 1}`}
              value={visible} readOnly={wordTimed} placeholder="Введите строку песни"
              onChange={event => updateLine(index, old => (old.match(lineStamp)?.[0] ?? '') + event.target.value)} />
            {wordTimed && <button className="icon-btn" type="button" title="Пословные метки в LRC" aria-label={`Открыть пословные метки строки ${index + 1}`}
              onClick={() => openRawLine(index)}><Code size={17} /></button>}
            <button type="button" className="btn btn-secondary btn-sm lyrics-mark" onClick={() => updateLine(index, old => retimeLyricLine(old, playTime()))}
              title="Взять время с дорожки" aria-label={`Поставить текущее время для строки ${index + 1}`}><Clock size={16} /> <span>Отметить</span></button>
            <button type="button" className="icon-btn" aria-label={`Удалить строку ${index + 1}`} onClick={() =>
              setText(value => value.split(/\r?\n/).filter((_, at) => at !== index).join('\n'))}><Trash size={16} /></button>
          </div>;
        })}
      </div>
      <div className="lyrics-editor-controls"><button className="btn btn-ghost btn-sm" type="button" onClick={addLine}><Plus size={16} /> Добавить строку</button>
        <button className="btn btn-secondary btn-sm" type="button" onClick={autoSync}>Подставить известные метки</button></div>
    </>}
    {view === 'lrc' && <>
      <label className="field"><span>Текст с метками LRC</span><textarea className="input lyrics-editor-input lyrics-editor-raw" rows={10} ref={input}
        spellCheck={false} value={text} onChange={event => setText(event.target.value)} /></label>
      <div className="lyrics-editor-controls">
        <button className="btn btn-secondary btn-sm" type="button" onClick={addStamp}>Отметить строку</button>
        <button className="btn btn-secondary btn-sm" type="button" onClick={addWordStamp} title="Поставьте метки до и после слова">Метка слова</button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={autoSync}>Подставить известные метки</button>
      </div>
    </>}
    {view === 'translation' && <div className="lyrics-editor-translation">
      <label className="field"><span>Перевод</span><textarea className="input lyrics-editor-input" rows={4} value={translation} onChange={event => setTranslation(event.target.value)} /></label>
      {localTranslator && <div className="playlist-refresh-actions">
        <select className="select" aria-label="Язык оригинала" value={language.source} onChange={event => setLanguage({ ...language, source: event.target.value })}>
          {Object.entries(languages).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
        <select className="select" aria-label="Язык перевода" value={language.target} onChange={event => setLanguage({ ...language, target: event.target.value })}>
          {Object.entries(languages).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
        <button className="btn btn-secondary btn-sm" type="button" disabled={translating || !text.trim() || language.source === language.target}
          onClick={() => void translate()}>{translating ? 'Переводим…' : 'Перевести на устройстве'}</button>
      </div>}
      <label className="field"><span>Романизация</span><textarea className="input lyrics-editor-input" rows={4} value={romanized} onChange={event => setRomanized(event.target.value)} /></label>
      <button className="btn btn-secondary btn-sm" type="button" onClick={() => setRomanized(text.replace(/[а-яё]/gi, letter => {
        const mapped = cyrillic[letter.toLowerCase()] ?? '';
        return letter === letter.toLowerCase() ? mapped : mapped.charAt(0).toUpperCase() + mapped.slice(1);
      }))}>Транслитерировать кириллицу</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </Modal>;
}
