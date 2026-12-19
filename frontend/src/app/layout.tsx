'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

export type Dictionary = Record<string, string | Record<string, string>>;

type PluralCategory = Intl.LDMLPluralRule;

const pluralRulesCache = new Map<string, Intl.PluralRules>();

function getPluralRules(locale: string): Intl.PluralRules {
  const cached = pluralRulesCache.get(locale);
  if (cached) return cached;

  try {
    const rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
    return rules;
  } catch {
    const fallback = new Intl.PluralRules('en');
    pluralRulesCache.set(locale, fallback);
    return fallback;
  }
}

export function pluralize(
  locale: string,
  count: number,
  forms: Partial<Record<PluralCategory, string>> & { other: string },
): string {
  const category = getPluralRules(locale).select(count);
  return forms[category] ?? forms.other;
}

interface I18nContextValue {
  locale: string;
  dir: 'rtl' | 'ltr';
  dictionary: Dictionary;
  isLoading: boolean;
  setLocale: (nextLocale: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

interface I18nProviderProps {
  initialLocale: string;
  initialDictionary?: Dictionary;
  loadDictionary: (locale: string) => Promise<Dictionary>;
  children: React.ReactNode;
}

const RTL_LANGUAGES = new Set(['ar', 'he', 'fa', 'ur']);

export function I18nProvider({
  initialLocale,
  initialDictionary = {},
  loadDictionary,
  children,
}: I18nProviderProps) {
  const [locale, setLocaleState] = useState<string>(initialLocale);
  const [dictionary, setDictionary] = useState<Dictionary>(initialDictionary);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const requestSeqRef = useRef<number>(0);

  useEffect(() => {
    let cancelled = false;
    const requestId = ++requestSeqRef.current;

    setIsLoading(true);

    loadDictionary(locale)
      .then((nextDict) => {
        if (cancelled || requestId !== requestSeqRef.current) return;
        setDictionary(nextDict);
      })
      .catch(() => {
        if (cancelled || requestId !== requestSeqRef.current) return;
      })
      .finally(() => {
        if (cancelled || requestId !== requestSeqRef.current) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [locale, loadDictionary]);

  const setLocale = useCallback((nextLocale: string) => {
    setLocaleState(nextLocale);
  }, []);

  const dir: 'rtl' | 'ltr' = RTL_LANGUAGES.has(locale.split('-')[0] ?? 'en')
    ? 'rtl'
    : 'ltr';

  const t = useCallback(
    (key: string, params?: Record<string, string | number>) => {
      const segments = key.split('.');
      let current: unknown = dictionary;
      for (const segment of segments) {
        if (typeof current !== 'object' || current === null || !(segment in current)) {
          return key;
        }
        current = (current as Record<string, unknown>)[segment];
      }
      if (typeof current !== 'string') return key;
      if (!params) return current;

      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
        current,
      );
    },
    [dictionary],
  );

  return (
    <I18nContext.Provider
      value={{ locale, dir, dictionary, isLoading, setLocale, t }}
    >
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}

async function readServerLocaleInputs(): Promise<{
  cookieLocale: string | undefined;
  acceptLanguage: string | null;
  nonce: string | undefined;
}> {
  let cookieLocale: string | undefined;
  let acceptLanguage: string | null = null;
  let nonce: string | undefined;

  try {
    const cookieStore = await cookies();
    cookieLocale = cookieStore.get('app:locale')?.value;
  } catch {
    cookieLocale = undefined;
  }

  try {
    const headerStore = await headers();
    acceptLanguage = headerStore.get('accept-language');
    nonce = headerStore.get('x-nonce') ?? undefined;
  } catch {
    acceptLanguage = null;
    nonce = undefined;
  }

  return { cookieLocale, acceptLanguage, nonce };
}

async function resolveServerLocale(): Promise<{
  locale: Locale;
  dir: 'ltr' | 'rtl';
  langTag: string;
  nonce: string | undefined;
}> {
  const localeTagMap: Record<Locale, string> = {
    en: 'en-US',
    es: 'es-ES',
    zh: 'zh-CN',
    ar: 'ar-SA',
    he: 'he-IL',
    fa: 'fa-IR',
  };
  const validLocales = new Set<Locale>(['en', 'es', 'zh', 'ar', 'he', 'fa']);

  const { cookieLocale, acceptLanguage, nonce } = await readServerLocaleInputs();

  let locale: Locale = 'en';
  if (cookieLocale && validLocales.has(cookieLocale as Locale)) {
    locale = cookieLocale as Locale;
  } else if (acceptLanguage) {
    const primary =
      acceptLanguage.split(',')[0]?.split(';')[0]?.trim().toLowerCase() ?? '';
    const match = (['ar', 'he', 'fa', 'es', 'zh'] as const).find((prefix) =>
      primary.startsWith(prefix),
    );
    if (match) locale = match;
  }

  const dir = getDir ? getDir(locale) : RTL_LANG_PREFIXES.some((p) => locale.startsWith(p)) ? 'rtl' : 'ltr';
  return { locale, dir, langTag: localeTagMap[locale], nonce };
}
