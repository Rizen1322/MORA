const TAG_TEXT: Record<string, string> = {
  explicit: 'E', clean: 'Clean', remix: 'Ремикс', live: 'Live', acoustic: 'Акустика', slowed: 'Slowed', 'sped-up': 'Sped up', reverb: 'Reverb',
  nightcore: 'Nightcore', instrumental: 'Инструментал', karaoke: 'Караоке', cover: 'Кавер', remaster: 'Ремастер', extended: 'Extended',
  'radio-edit': 'Radio edit', demo: 'Демо', mashup: 'Мэшап', 'bass-boosted': 'Bass boosted', '8d': '8D', uncensored: 'Uncensored',
};

export function VersionTags({ labels, explicit }: { labels: { tag: string; origin: 'source' | 'title' }[]; explicit?: boolean }) {
  const shown = labels.filter((l) => l.tag !== 'explicit');
  return <>
    {(explicit || labels.some((l) => l.tag === 'explicit')) && <abbr className="version-tag explicit" title="Источник отмечает ненормативную лексику">E</abbr>}
    {shown.map((l) => <span key={l.tag} className={`version-tag ${l.origin}`} title={l.origin === 'source' ? 'Так указано источником' : 'Предположение по названию'}>{TAG_TEXT[l.tag] ?? l.tag}</span>)}
  </>;
}
