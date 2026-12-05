import { useRef, useState } from 'react';
import { api, type Lyrics, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Modal } from './common.tsx';

const stamp = (seconds: number, word = false) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const value = `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  return word ? `<${value}>` : `[${value}]`;
};
const lineStamp = /^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/;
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
  return <div className="lyrics-editor-transport" role="group" aria-label="Прослушивание для разметки">
    <button className="btn btn-ghost btn-sm" aria-label="Назад на 5 секунд" onClick={() => seek(-5)}>−5 с</button>
    <button className="btn btn-secondary btn-sm" onClick={() => controller.toggle()}>{playing ? 'Пауза' : 'Слушать'}</button>
    <button className="btn btn-ghost btn-sm" aria-label="Вперёд на 5 секунд" onClick={() => seek(5)}>+5 с</button>
    <span className="caption muted tnum">{fmtTime(second)}</span>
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
  const input = useRef<HTMLTextAreaElement>(null);
  const addStamp = () => {
    const start = text.lastIndexOf('\n', Math.max(-1, (input.current?.selectionStart ?? 0) - 1)) + 1;
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? text.length : end);
    const time = stamp(controller.state.position);
    setText(text.slice(0, start) + time + line.replace(lineStamp, '') + text.slice(end === -1 ? text.length : end));
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + time.length, start + time.length); });
  };
  const addWordStamp = () => {
    const position = input.current?.selectionStart ?? 0;
    const marker = stamp(controller.state.position, true);
    setText(text.slice(0, position) + marker + text.slice(position));
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(position + marker.length, position + marker.length); });
  };
  const autoSync = () => {
    const anchors = data?.wordLines?.length ? data.wordLines : data?.lines ?? [];
    let cursor = 0, matched = 0;
    setText(text.split('\n').map(line => {
      if (!line.trim() || lineStamp.test(line)) return line;
      const key = normalized(line);
      const at = anchors.findIndex((ref, index) => index >= cursor && normalized(ref.text) === key);
      if (at < 0) return line;
      cursor = at + 1; matched++;
      return stamp(anchors[at].t) + line;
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
  return <Modal title="Редактор текста" onClose={() => { if (!busy) onClose(); }} actions={<div className="playlist-refresh-actions">
    <button className="btn btn-ghost" onClick={onClose} disabled={busy}>Отмена</button>
    <button className="btn btn-secondary" onClick={download} disabled={!text.trim()}>Скачать LRC</button>
    <button className="btn btn-primary" onClick={() => void save()} disabled={busy || !text.trim()}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
  </div>}>
    <LyricTransport />
    <label className="field"><span>Текст и тайм-метки</span><textarea className="input lyrics-editor-input" rows={10} ref={input} spellCheck={false} value={text} onChange={event => setText(event.target.value)} /></label>
    <div className="playlist-refresh-actions">
      <button className="btn btn-secondary btn-sm" type="button" onClick={addStamp}>Текущая позиция</button>
      <button className="btn btn-secondary btn-sm" type="button" onClick={addWordStamp} title="Поставьте метки до и после слова">Метка слова</button>
      <button className="btn btn-secondary btn-sm" type="button" onClick={autoSync}>Связать по совпадающим строкам</button>
    </div>
    <details><summary>Перевод и романизация</summary>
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
    </details>
    <label className="field"><span>Куда сохранить</span><select className="select" value={target} onChange={event => setTarget(event.target.value as typeof target)}>
      <option value="library">В медиатеку</option>
      {track.provider === 'local' && <option value="sidecar">В .lrc рядом с аудио</option>}
      {track.writableTags && <option value="tags">В теги аудиофайла</option>}
    </select></label>
    {message && <p role="status">{message}</p>}
  </Modal>;
}
