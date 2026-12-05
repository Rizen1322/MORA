import { useT, type Language } from '../i18n/index.ts';

/** Endonyms stay the same in every interface language, as language pickers expect. */
const LANGUAGES: { code: Language; name: string }[] = [
  { code: 'ru', name: 'Русский' },
  { code: 'en', name: 'English' },
];

/** Compact RU/EN switch for the sidebar footer. */
export function LanguageSwitch() {
  const { t, language, setLanguage } = useT();
  return (
    <div role="group" aria-label={t('language.label')} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '0 12px 2px' }}>
      {LANGUAGES.map(({ code, name }) => (
        <button
          key={code}
          type="button"
          className="chip"
          aria-label={name}
          aria-pressed={language === code}
          title={name}
          lang={code}
          onClick={() => setLanguage(code)}
          style={{ height: 30, padding: '0 10px', fontSize: 12 }}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
