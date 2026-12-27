import assert from "node:assert/strict";
import { act, useEffect } from "react";
import { Effect } from "effect";
import { createSearchAPI } from "fumadocs-core/search/server";
import { registerDom, render, waitUntil } from "@/test/dom";
import { scopedMockFetch } from "@/test/fakes";
import { effectTest, readTestBody } from "@/tests/effect-test";
import {
  docsSearchUrl,
  maxSearchPages,
  searchLanguages,
  useDocsSearch,
} from "./docs-search-client";
import type { Locale } from "./i18n";

registerDom();

type SearchState = ReturnType<typeof useDocsSearch>;

function SearchProbe({
  locale,
  report,
}: {
  locale: Locale;
  report: (state: SearchState) => void;
}) {
  const state = useDocsSearch(locale);
  useEffect(() => {
    report(state);
  }, [report, state]);
  return null;
}

const cases: { locale: Locale; title: string; query: string }[] = [
  { locale: "en", title: "Upload a skin", query: "upload" },
  { locale: "es", title: "Subir una skin", query: "subir" },
  { locale: "ru", title: "Загрузить скин", query: "загрузить" },
  { locale: "pt-BR", title: "Enviar uma skin", query: "enviar" },
];

for (const { locale, title, query } of cases) {
  effectTest(
    `search loads only the ${locale} index and recovers after a failed download`,
    () =>
      Effect.gen(function* () {
        const server = createSearchAPI("advanced", {
          language: searchLanguages[locale],
          indexes: Array.from({ length: maxSearchPages + 1 }, (_, i) => ({
            id: `page-${i}`,
            title,
            url: `/docs/page-${i}`,
            structuredData: {
              headings: [],
              contents: [{ heading: undefined, content: title }],
            },
          })),
        });
        const response = yield* Effect.promise(() => server.staticGET());
        const data: unknown = yield* readTestBody(() => response.json());
        let reads = 0;
        const network = yield* scopedMockFetch(() =>
          ++reads === 1
            ? new Response("Unavailable", { status: 503 })
            : Response.json(data),
        );
        let current: SearchState;
        const report = (state: SearchState) => {
          current = state;
        };
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            render(<SearchProbe locale={locale} report={report} />),
          ),
          (view) =>
            Effect.sync(() => {
              view.unmount();
            }),
        );
        act(() => {
          current.onSearchChange(query);
        });
        yield* waitUntil(() => Boolean(current.error));
        assert.deepEqual(
          network.calls.map((call) => call.url),
          [docsSearchUrl(locale)],
        );

        const again = locale === "ru" ? query.slice(0, -1) : query;
        act(() => {
          if (query === again) current.retry();
          else current.onSearchChange(again);
        });
        yield* waitUntil(() => current.data?.query === again);
        const result = () => current;
        assert.equal(result().error, undefined);
        assert.equal(result().search, again);
        const pages = result().data?.items.flatMap((item) =>
          item.type === "page" ? [item.content] : [],
        );
        assert.equal(pages?.length, maxSearchPages);
        assert.ok(pages.every((page) => page === title));
        assert.equal(network.calls.length, 2);
        assert.ok(
          network.calls[1]?.url.startsWith(`${docsSearchUrl(locale)}?`),
        );

        act(() => {
          current.onSearchChange(again.toUpperCase());
        });
        yield* waitUntil(() => current.data?.query === again.toUpperCase());
        assert.equal(network.calls.length, 2);
      }),
  );
}
