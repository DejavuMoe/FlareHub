import i18next, { type BackendModule } from 'i18next';
import { initReactI18next } from 'react-i18next';

/**
 * Each language is its own chunk (`./en`, `./zh-CN`), so the first screen downloads only the one in use. Both
 * hold every key (each Chinese group is type-checked against its English one), so there is no fallback language
 * to load as well. Switching language loads the other chunk before the switch takes effect.
 */
const bundles = {
  en: () => import('./en'),
  'zh-CN': () => import('./zh-CN'),
} as const;

export type Language = keyof typeof bundles;

const bundleBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, _namespace, callback) {
    const load = bundles[language as Language];
    if (!load) return callback(null, {});
    load().then((module) => callback(null, module.default), (error: Error) => callback(error, false));
  },
};

const initialLanguage: Language = (() => {
  const saved = localStorage.getItem('flarehub.language');
  if (saved === 'en' || saved === 'zh-CN') return saved;
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
})();

i18next.on('languageChanged', (language) => {
  document.documentElement.lang = language;
  localStorage.setItem('flarehub.language', language);
});

/** Loads the English strings without switching to them, e.g. to match English keywords while showing Chinese. */
export const loadEnglish = () => i18next.loadLanguages('en');

export default i18next.use(bundleBackend).use(initReactI18next).init({
  lng: initialLanguage,
  supportedLngs: Object.keys(bundles),
  load: 'currentOnly',
  fallbackLng: false,
  interpolation: { escapeValue: false },
});
