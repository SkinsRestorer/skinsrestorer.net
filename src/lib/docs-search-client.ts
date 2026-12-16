import type { SortedResult } from "fumadocs-core/search";
import type { SearchClient } from "fumadocs-core/search/client";
import { staticClient } from "fumadocs-core/search/client/orama-static";
import { Effect, Schema } from "effect";
import { create, type Language } from "zbsearch";
import { runHttpEffect } from "./effect-http";
import { isLocale, type Locale } from "./i18n";

const TaggedFailure = Schema.TaggedError;
class DocsSearchError extends TaggedFailure<
  DocsSearchError,
  { readonly brand: unique symbol }
>()("DocsSearchError", { message: Schema.String, cause: Schema.Unknown }) {}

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
export function rankDocsResults(
  results: SortedResult[],
  query: string,
): SortedResult[] {
  const terms = words(query);
  const groups: [SortedResult, ...SortedResult[]][] = [];
  for (const result of results) {
    const last = groups.at(-1);
    if (result.type === "page" || !last) groups.push([result]);
    else last.push(result);
  }
  const tier = (group: [SortedResult, ...SortedResult[]]) => {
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

/** Match the server tokenizer when loading the exported locale database. */
export function createDocsSearchClient(
  locale: Locale,
  from = docsSearchUrl(locale),
): SearchClient {
  const connect = (url: string) =>
    staticClient({
      from: url,
      locale,
      // The limit caps raw hits before grouping. Fewer hits per page leave room
      // for more pages, which the ranking below then reorders.
      search: { limit: 80, groupBy: { properties: ["page_id"], maxResult: 3 } },
      initDB: (language) =>
        create({
          schema: { _: "string" },
          language:
            (isLocale(language) ? searchLanguages[language] : undefined) ??
            "english",
        }),
    });
  let client = connect(from);
  let attempt = 0;
  let loaded = false;
  /**
   * Fumadocs caches the database promise per URL, including a failed
   * download. After a failure, the next search loads from a new URL, so
   * search recovers without a page reload.
   */
  const reconnect = (failed: SearchClient) =>
    Effect.sync(() => {
      if (loaded || client !== failed) return;
      attempt += 1;
      client = connect(
        `${from}${from.includes("?") ? "&" : "?"}retry=${attempt}`,
      );
    });
  const search = Effect.fn("DocsSearch.search")(function* (query: string) {
    const current = client;
    const results = yield* Effect.tryPromise({
      try: () => Promise.resolve(current.search(query)),
      catch: (cause) =>
        DocsSearchError.make({
          cause,
          message:
            cause instanceof Error ? cause.message : "Docs search failed",
        }),
    }).pipe(Effect.tapError(() => reconnect(current)));
    // A successful query proves the cached database promise has resolved.
    // Later query errors cannot be fixed by downloading that database again.
    if (client === current) loaded = true;
    return rankDocsResults(results, query);
  });
  return {
    ...(client.deps === undefined ? {} : { deps: client.deps }),
    // Fumadocs calls this with each query and shows the rejection's error.
    search: (query) => runHttpEffect(search(query)),
  };
}
