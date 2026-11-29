import en from '../ui/locales/en.json';
import ru from '../ui/locales/ru.json';
import de from '../ui/locales/de.json';
import fr from '../ui/locales/fr.json';
import es from '../ui/locales/es.json';
import pt from '../ui/locales/pt.json';
import sr from '../ui/locales/sr.json';
import { mapLocaleTag, type SUPPORTED_LANGUAGES } from '../ui/language.js';

type SupportedLocale = (typeof SUPPORTED_LANGUAGES)[number];

const LOCALE_CATALOGS: Record<SupportedLocale, Record<string, unknown>> = {
  en,
  ru,
  de,
  fr,
  es,
  pt,
  sr,
};

/**
 * Resolves a BCP 47 / language tag to one of the 7 canonical Money Flow UI
 * locale dictionaries (`en` fallback). Kept strictly in Worker runtime so the
 * MCP App client bundle only ships `en` and fetches non-`en` locales lazily.
 */
export function resolveMcpAppLocale(requested?: unknown): {
  locale: SupportedLocale;
  messages: Record<string, unknown>;
} {
  const locale = mapLocaleTag(requested) ?? 'en';
  return {
    locale,
    messages: LOCALE_CATALOGS[locale] ?? LOCALE_CATALOGS.en,
  };
}
