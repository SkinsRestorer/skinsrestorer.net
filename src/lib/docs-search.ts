import { createFromSource } from "fumadocs-core/search/server";
import { Effect } from "effect";
import { searchLanguages } from "./docs-search-client";
import type { Locale } from "./i18n";
import { source } from "./source";

/** Build only this locale's pages, using the same tokenizer as the browser. */
export const docsSearchIndex = Effect.fn("Docs.searchIndex")(function* (
  locale: Locale,
) {
  const search = createFromSource(
    { ...source, getPages: () => source.getPages(locale) },
    { language: searchLanguages[locale] },
  );
  return yield* Effect.promise(() => search.staticGET());
});
