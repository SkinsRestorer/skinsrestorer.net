import { Option, Result } from "effect";
import { defineI18n } from "fumadocs-core/i18n";

export const locales = ["en", "ru", "es", "pt-BR"] as const;
export type Locale = (typeof locales)[number];
export const localeNames: Record<Locale, string> = {
  en: "English",
  ru: "Русский",
  es: "Español",
  "pt-BR": "Português (Brasil)",
};
export const localeOptions = locales.map((code) => ({
  locale: code,
  name: localeNames[code],
}));

export const i18n = defineI18n({
  defaultLanguage: "en",
  languages: [...locales],
  hideLocale: "default-locale",
  fallbackLanguage: "en",
});

export function isLocale(value: string | undefined): value is Locale {
  return locales.some((locale) => locale === value);
}

/** The URL owns the locale, including during SSR. Never use a module global. */
export function splitLocalePath(pathname: string): {
  locale: Locale;
  path: string;
} {
  const [first, ...rest] = pathname.replace(/^\//u, "").split("/");
  return isLocale(first)
    ? { locale: first, path: `/${rest.join("/")}`.replace(/\/$/u, "") || "/" }
    : { locale: "en", path: pathname.replace(/\/$/u, "") || "/" };
}

export function localizePath(path: string, locale: Locale): string {
  const url = new URL(path, "https://skinsrestorer.net");
  const bare = splitLocalePath(url.pathname).path;
  const localized =
    locale === "en" ? bare : `/${locale}${bare === "/" ? "" : bare}`;
  return `${localized}${url.search}${url.hash}`;
}

/** The path of `href` without its locale, query, or hash. */
export function pagePath(href: string): string {
  const [pathname = ""] = href.split(/[?#]/u);
  return splitLocalePath(pathname).path;
}

/** Legal text and service endpoints remain at their existing English URLs. */
export function hasLocalizedPages(href: string): boolean {
  const path = pagePath(href);
  return (
    path === "/" ||
    [
      "/studio",
      "/upload",
      "/generator",
      "/editor",
      "/pricing",
      "/docs",
      "/docs.mdx",
    ].includes(path) ||
    path.startsWith("/docs/")
  );
}

export type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** Local storage, or undefined where the browser blocks it. */
export function browserStorage(): PreferenceStorage | undefined {
  // Reading `localStorage` throws where the browser blocks storage.
  return Option.liftThrowable((): PreferenceStorage => localStorage)().pipe(
    Option.getOrUndefined,
  );
}

const lastLocaleKey = "skinsrestorer:locale";

/** The locale of the last localized page that this browser showed. */
export function lastLocale(
  storage: PreferenceStorage | undefined,
): Locale | undefined {
  return Option.liftThrowable(() => storage?.getItem(lastLocaleKey))().pipe(
    Option.flatMap(Option.fromNullishOr),
    Option.filter(isLocale),
    Option.getOrUndefined,
  );
}

export function rememberLocale(
  storage: PreferenceStorage | undefined,
  locale: Locale,
): void {
  // When storage refuses the write, English-only pages link to English pages.
  Result.try(() => storage?.setItem(lastLocaleKey, locale));
}

export function localizeHref(href: string, locale: Locale): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  return hasLocalizedPages(href) ? localizePath(href, locale) : href;
}

const docFileSuffix = new RegExp(`(?:\\.(${locales.join("|")}))?\\.mdx?$`, "u");

/**
 * Parse Fumadocs' dot convention without treating the locale as a slug.
 * Callers pass `.md` and `.mdx` files. Another name keeps its full path.
 */
export function docFileInfo(file: string) {
  const normalized = file.replaceAll("\\", "/");
  const suffix = docFileSuffix.exec(normalized);
  const name = suffix ? normalized.slice(0, suffix.index) : normalized;
  const suffixLocale = suffix?.[1];
  const locale: Locale = isLocale(suffixLocale) ? suffixLocale : "en";
  const slug = name.replace(/(^|\/)index$/u, "");
  const path = `/docs/${slug}`.replace(/\/$/u, "");
  return { locale, path, slugs: slug.split("/").filter(Boolean) };
}

/** Each locale has its own files, including pages that use the English text. */
export function docsMetadataUrl(locale: Locale, slugs: readonly string[]) {
  return `/api/docs-page/${[locale, ...slugs].map((part) => encodeURIComponent(part)).join("/")}.json`;
}
