import type { SortedResult } from "fumadocs-core/search";
import {
  type SearchResultTable,
  useStaticSearch,
} from "fumadocs-core/search/client";
import { Number as Num } from "effect";
import { useMemo, useState } from "react";
import { create, type Language } from "zbsearch";
import type { Locale } from "./i18n";

export const searchLanguages: Record<Locale, Language> = {
  en: "english",
  ru: "russian",
  es: "spanish",
  "pt-BR": "portuguese",
};

/** Search shows at most this many pages, each with its matching sections. */
export const maxSearchPages = 12;

function words(value: string) {
  return value
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Accept prefixes while typing and short inflections such as plurals. */
function matchesAll(text: string, terms: string[]) {
  const candidates = words(text);
  return terms.every((term) =>
    candidates.some(
      (word) =>
        word.startsWith(term) ||
        (word.length >= 4 &&
          term.startsWith(word) &&
          term.length - word.length <= 2),
    ),
  );
}

/**
 * Body text often outscores a short page title, so a page named after the
 * query can fall below pages that only mention it. Move pages whose title, then
 * pages whose heading, contains every query word ahead of the rest. Keep the
 * engine's order inside each tier.
 */
export function rankDocsResults<T extends SortedResult | SearchResultTable>(
  results: T[],
  query: string,
): T[] {
  const terms = words(query);
  const groups: [T, ...T[]][] = [];
  for (const result of results) {
    const last = groups.at(-1);
    if (result.type === "page" || !last) groups.push([result]);
    else last.push(result);
  }
  const tier = (group: [T, ...T[]]) => {
    if (terms.length === 0) return 0;
    const [first] = group;
    if (first.type === "page" && matchesAll(first.content, terms)) return 2;
    return group.some(
      (result) =>
        result.type === "heading" && matchesAll(result.content, terms),
    )
      ? 1
      : 0;
  };
  const ranked = groups.map((group) => ({ group, tier: tier(group) }));
  // Take each tier in the engine's order. Chrome 109 has no toSorted.
  return [2, 1, 0]
    .flatMap((level) => ranked.filter((item) => item.tier === level))
    .slice(0, maxSearchPages)
    .flatMap(({ group }) => group);
}

/** The build prerenders one search index file per locale. */
export function docsSearchUrl(locale: Locale) {
  return `/api/search/${locale}`;
}

/** Match the server tokenizer when opening the exported index. */
export function createDocsSearchIndex(locale: Locale) {
  return create({
    schema: { content: "string", url: "string" },
    language: searchLanguages[locale],
  });
}

export function useDocsSearch(locale: Locale) {
  const [attempt, setAttempt] = useState(0);
  const url = docsSearchUrl(locale);
  const { data, onSearchChange, ...state } = useStaticSearch({
    from: attempt === 0 ? url : `${url}?retry=${attempt}`,
    locale,
    initDB: () => createDocsSearchIndex(locale),
    // The limit counts raw hits. Keep room for pages beyond the first few.
    search: { limit: 80, groupBy: { properties: ["page_id"], maxResult: 3 } },
  });
  const ranked = useMemo(
    () =>
      data && {
        query: data.query,
        items: rankDocsResults(data.items, data.query),
      },
    [data],
  );

  // Fumadocs caches rejected downloads by URL. Let readers retry with the
  // same query or start a fresh request when they change it.
  function retry() {
    setAttempt(Num.increment);
  }
  return {
    ...state,
    ...(ranked === undefined ? {} : { data: ranked }),
    retry,
    onSearchChange(query: string) {
      if (state.error && !state.isLoading) retry();
      onSearchChange(query);
    },
  };
}
