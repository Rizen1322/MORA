import { ListenRoomGroup } from '../components/ListenRoomGroup.tsx';
import { useT } from '../i18n/index.ts';

export function RoomPage() {
  const { tr } = useT();
  return (
    <div className="main-inner">
      <header className="page-head">
        <div>
          <h1 className="page-title">{tr('Совместное прослушивание', 'Listen Together')}</h1>
          <p className="caption muted">
            {tr('Слушайте музыку и Мою волну синхронно с друзьями из любой сети.', 'Listen to tracks and My Wave together in sync with friends anywhere.')}
          </p>
        </div>
      </header>
      <ListenRoomGroup />
    </div>
  );
}
