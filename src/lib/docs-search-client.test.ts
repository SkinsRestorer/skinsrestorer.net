import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import { createSearchAPI } from "fumadocs-core/search/server";
import type { SortedResult } from "fumadocs-core/search";
import {
  createDocsSearchClient,
  rankDocsResults,
  searchLanguages,
} from "./docs-search-client";
import type { Locale } from "./i18n";
import { mockFetch } from "@/test/fakes";

type DocsSearchClient = ReturnType<typeof createDocsSearchClient>;

/** Search with `client`, whose results may come synchronously or as a promise. */
const search = (client: DocsSearchClient, query: string) =>
  Promise.resolve(client.search(query));

/** The search database that the static export of `server` writes. */
const exportedDatabase = (server: ReturnType<typeof createSearchAPI>) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => server.staticGET());
    const data: unknown = yield* Effect.promise(() => response.json());
    return data;
  });

const cases: { locale: Locale; title: string; query: string }[] = [
  { locale: "en", title: "Upload a skin", query: "upload" },
  { locale: "es", title: "Subir una skin", query: "subir" },
  { locale: "ru", title: "Загрузить скин", query: "загрузить" },
  { locale: "pt-BR", title: "Enviar uma skin", query: "enviar" },
];

for (const { locale, title, query } of cases) {
  effectTest(`the static client searches the exported ${locale} database`, () =>
    Effect.gen(function* () {
      const server = createSearchAPI("advanced", {
        language: searchLanguages[locale],
        indexes: [
          {
            id: "upload",
            title,
            url: "/docs/features/skin-upload",
            structuredData: {
              headings: [],
              contents: [{ heading: undefined, content: title }],
            },
          },
        ],
      });
      const data = yield* exportedDatabase(server);
      const from = `https://docs-search.test/${locale}`;
      const network = mockFetch((url) =>
        url === from
          ? Response.json({ type: "i18n", data: { [locale]: data } })
          : new Response("Not found", { status: 404 }),
      );
      try {
        const results = yield* Effect.promise(() =>
          search(createDocsSearchClient(locale, from), query),
        );
        assert.ok(results.some((result) => result.content === title));
        assert.ok(
          results.some((result) => result.url === "/docs/features/skin-upload"),
        );
      } finally {
        network.restore();
      }
    }),
  );
}

effectTest("search loads the database again after a failed download", () =>
  Effect.gen(function* () {
    const server = createSearchAPI("advanced", {
      language: "english",
      indexes: [
        {
          id: "install",
          title: "Install SkinsRestorer",
          url: "/docs/installation",
          structuredData: {
            headings: [],
            contents: [
              { heading: undefined, content: "Install SkinsRestorer" },
            ],
          },
        },
      ],
    });
    const data = yield* exportedDatabase(server);
    const from = "https://docs-search.test/retry";
    let reads = 0;
    const network = mockFetch(() =>
      ++reads === 1
        ? new Response("Unavailable", { status: 503 })
        : Response.json({ type: "i18n", data: { en: data } }),
    );
    try {
      const client = createDocsSearchClient("en", from);
      yield* Effect.promise(() =>
        assert.rejects(() => search(client, "install")),
      );
      const results = yield* Effect.promise(() => search(client, "install"));
      assert.ok(results.some((result) => result.url === "/docs/installation"));
      const [failed, retried] = network.calls.map((call) => call.url);
      assert.equal(network.calls.length, 2);
      assert.ok(failed?.startsWith(from));
      assert.ok(retried?.startsWith(from));
      // A new URL, so an HTTP cache cannot replay the failed response.
      assert.notEqual(failed, retried);
    } finally {
      network.restore();
    }
  }),
);

effectTest("each locale loads only its own index file", () =>
  Effect.gen(function* () {
    const network = mockFetch(
      () => new Response("Unavailable", { status: 503 }),
    );
    try {
      yield* Effect.promise(() =>
        assert.rejects(() => search(createDocsSearchClient("pt-BR"), "skin")),
      );
      assert.deepEqual(
        network.calls.map((call) => call.url),
        ["/api/search/pt-BR"],
      );
    } finally {
      network.restore();
    }
  }),
);

function page(url: string, title: string, ...hits: SortedResult[]) {
  return [{ id: url, url, type: "page" as const, content: title }, ...hits];
}

function hit(url: string, type: "heading" | "text", content: string) {
  return { id: `${url}-${content}`, url, type, content };
}

const results = [
  ...page(
    "/docs/features",
    "Use skins",
    hit("/docs/features", "text", "Use a cape: copied capes."),
  ),
  ...page(
    "/docs/concepts/skin-properties",
    "Signed skin properties",
    hit("/docs/concepts/skin-properties", "heading", "Model and cape"),
  ),
  ...page("/docs/features/capes", "Use skins with capes"),
];

const pageOrder = (list: SortedResult[]) =>
  list.filter((result) => result.type === "page").map((result) => result.url);

test("pages named after the query come first, then matching headings", () => {
  assert.deepEqual(pageOrder(rankDocsResults(results, "cape")), [
    "/docs/features/capes",
    "/docs/concepts/skin-properties",
    "/docs/features",
  ]);
});

test("ranking keeps each page's hits with their page", () => {
  const ranked = rankDocsResults(results, "cape");
  assert.equal(ranked.length, results.length);
  assert.equal(ranked[1]?.url, "/docs/concepts/skin-properties");
  assert.equal(ranked[2]?.content, "Model and cape");
});

test("a plural query still matches a singular title", () => {
  const list = [
    ...page("/docs/reference/storage", "Configuration reference"),
    ...page("/docs/troubleshooting/permissions", "Permission problems"),
  ];
  assert.deepEqual(pageOrder(rankDocsResults(list, "permissions")), [
    "/docs/troubleshooting/permissions",
    "/docs/reference/storage",
  ]);
});

test("titles match without case or accent differences", () => {
  const list = [
    ...page("/ru/docs", "Документация"),
    ...page("/ru/docs/installation", "Установка SkinsRestorer"),
    ...page("/pt-BR/docs/configuration", "Configuração"),
  ];
  assert.deepEqual(pageOrder(rankDocsResults(list, "установ")), [
    "/ru/docs/installation",
    "/ru/docs",
    "/pt-BR/docs/configuration",
  ]);
  assert.equal(
    pageOrder(rankDocsResults(list, "CONFIGURACAO"))[0],
    "/pt-BR/docs/configuration",
  );
});

test("results without a title or heading match keep the engine order", () => {
  assert.deepEqual(pageOrder(rankDocsResults(results, "signatures")), [
    "/docs/features",
    "/docs/concepts/skin-properties",
    "/docs/features/capes",
  ]);
});
