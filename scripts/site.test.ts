import { failedRequest } from "@/test/fakes";
import assert from "node:assert/strict";
import { version } from "../documentation/verified-release.json";
import {
  createDocsSearchClient,
  docsSearchUrl,
  maxSearchPages,
} from "../src/lib/docs-search-client";
import { docsTreeUrl } from "../src/lib/docs-tree";
import { isLocale } from "../src/lib/i18n";
import { localizedSitePages } from "../src/lib/site-pages";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import { fromJSON, type SerovalJSON } from "seroval";
import { requestSite } from "./lib/site-request";
import { docsMetadataFunctionId } from "./static-docs";
import { Cause, Config, Effect, Exit, Option, Record } from "effect";
import { toolFilesLayer, walkFiles } from "./lib/runtime";
import { readTestBody, effectTest, toPromise } from "@/tests/effect-test";

// Run against `bun run preview` with `bun run test:site` after building.
const baseUrl = await toPromise(
  Config.String("SITE_TEST_URL").pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
  ),
);

function isSerovalJson(value: unknown): value is SerovalJSON {
  return (
    typeof value === "object" &&
    value !== null &&
    "t" in value &&
    typeof value.t === "object" &&
    value.t !== null &&
    "f" in value &&
    typeof value.f === "number" &&
    "m" in value &&
    Array.isArray(value.m)
  );
}

/** Set or, for undefined, remove `NODE_ENV` in the real process environment. */
function setNodeEnv(value: string | undefined) {
  if (value === undefined) {
    // TanStack's static middleware client reads the real NODE_ENV, so the test restores it there.
    delete process.env.NODE_ENV;
    return;
  }
  // TanStack's static middleware client reads the real NODE_ENV, so the test switches it there.
  process.env.NODE_ENV = value;
}

/**
 * Ask TanStack's own static middleware client which cache file a production
 * browser requests, instead of copying its private cache-key formula.
 */
const staticDocsMetadataPath = Effect.fn("staticDocsMetadataPath")(function* (
  data: string[],
) {
  const client = staticFunctionMiddleware.options.client;
  assert.ok(client, "Static function middleware has no client handler");
  const globals = globalThis as { document?: unknown };
  const environment = yield* Config.String("NODE_ENV").pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
  );
  const saved = {
    fetch: globalThis.fetch,
    document: globals.document,
    environment,
  };
  // Stop at the request. Decoding the response needs the Start runtime.
  const stop = new Error("Captured static cache request");
  let captured: string | undefined;
  const exit = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      globalThis.fetch = Object.assign(
        (input: string | URL | Request) => {
          captured = input instanceof Request ? input.url : String(input);
          return failedRequest(stop);
        },
        { preconnect: saved.fetch.preconnect },
      );
      // The client reads the static cache only in a production browser.
      globals.document = {};
      setNodeEnv("production");
    }),
    () =>
      // The route validator types this data, but the shared middleware type
      // does not see it, so call the client handler untyped.
      Effect.promise(() => {
        const result: unknown = Reflect.apply(client, undefined, [
          {
            data,
            context: {},
            serverFnMeta: { id: docsMetadataFunctionId },
            next: () =>
              failedRequest(new Error("Static middleware skipped the cache")),
          },
        ]);
        return Promise.resolve(result);
      }).pipe(Effect.exit),
    () =>
      Effect.sync(() => {
        globalThis.fetch = saved.fetch;
        globals.document = saved.document;
        setNodeEnv(saved.environment);
      }),
  );
  if (Exit.isSuccess(exit))
    assert.fail("Static middleware did not request the cache");
  const error = Cause.squash(exit.cause);
  if (error === stop && captured) return captured;
  return yield* new Cause.UnknownError(error);
});

const text = (response: Response) => readTestBody(() => response.text());
const json = (response: Response) =>
  readTestBody((): Promise<unknown> => response.json());

/** Check the site at `siteUrl` against the `docFiles` docs pages in the source tree. */
const checkProductionRoutes = Effect.fn("checkProductionRoutes")(function* (
  siteUrl: string,
  docFiles: number,
) {
  const request = (path: string, options?: Parameters<typeof requestSite>[1]) =>
    Effect.promise(() => requestSite(new URL(path, siteUrl), options));
  /** The body of the page at `path`. */
  const page = (path: string) => request(path).pipe(Effect.flatMap(text));

  for (const [path, heading] of [
    ["/", "Change skins with one command"],
    ["/studio", "Skin Studio"],
    ["/generator", "Custom skin generator"],
    ["/upload", "Upload a skin"],
    ["/pricing", "Free and supporter plans"],
    ["/privacy-policy", "Privacy Policy"],
    ["/terms-of-service", "Terms of Service"],
    ["/cookie-policy", "Cookie Policy"],
    ["/docs", "SkinsRestorer documentation"],
    ["/docs/installation", "Install SkinsRestorer"],
  ] as const) {
    const response = yield* request(path);
    assert.equal(response.status, 200, path);
    assert.equal(
      response.headers.get("x-content-type-options"),
      "nosniff",
      path,
    );
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN", path);
    assert.ok(
      response.headers.has("etag") ||
        ["HIT", "MISS", "EXPIRED", "REVALIDATED"].includes(
          response.headers.get("cf-cache-status") ?? "",
        ),
      `Page must be served as a static asset: ${path}`,
    );
    assert.match(
      response.headers.get("content-type") ?? "",
      /text\/html/u,
      path,
    );
    const html = yield* text(response);
    const title = /<h1\b[^>]*>([\s\S]*?)<\/h1>/u
      .exec(html)?.[1]
      ?.replaceAll(/<[^>]+>/gu, "")
      .trim();
    assert.equal(title, heading, `Missing page heading: ${path}`);
    assert.ok(
      html.includes(
        `href="https://skinsrestorer.net${path === "/" ? "/" : path}"`,
      ),
      `Missing canonical URL: ${path}`,
    );
  }

  for (const [locale, heading] of [
    ["ru", "Загрузка скина"],
    ["es", "Subir skin"],
    ["pt-BR", "Enviar skin"],
  ] as const) {
    const response = yield* request(`/${locale}/upload?skin=example`);
    assert.equal(response.status, 200);
    const html = yield* text(response);
    assert.ok(html.includes(`<html lang="${locale}"`));
    assert.match(html, /<html [^>]*translate="no"/u);
    assert.match(html, /<body [^>]*translate="no"/u);
    assert.ok(html.includes(heading));
    assert.ok(
      html.includes(
        `rel="canonical" href="https://skinsrestorer.net/${locale}/upload"`,
      ),
    );
    for (const language of ["en", "ru", "es", "pt-BR", "x-default"]) {
      assert.ok(html.includes(`hrefLang="${language}"`));
    }
    assert.ok(!/rel="canonical"[^>]+skin=/u.test(html));
    const translated = yield* page(`/${locale}/docs/installation`);
    assert.ok(
      translated.includes(
        `rel="canonical" href="https://skinsrestorer.net/${locale}/docs/installation"`,
      ),
    );
    assert.ok(translated.includes('id="before-you-start"'));
    const fallback = yield* page(`/${locale}/docs/development`);
    assert.ok(
      fallback.includes(
        'rel="canonical" href="https://skinsrestorer.net/docs/development"',
      ),
    );
    assert.ok(fallback.includes('lang="en"'));
    assert.ok(!fallback.includes(`hrefLang="${locale}"`));
    const markdown = yield* request(`/${locale}/docs/installation.mdx`);
    assert.equal(markdown.status, 200);
    assert.equal(markdown.headers.get("content-language"), locale);
    assert.ok(
      (yield* text(markdown)).includes(`\nSkinsRestorer: ${version}\n`),
    );
    assert.equal(
      markdown.headers.get("link"),
      `<https://skinsrestorer.net/${locale}/docs/installation>; rel="canonical"`,
    );
    const fallbackMarkdown = yield* request(`/${locale}/docs/development.mdx`);
    assert.equal(fallbackMarkdown.headers.get("content-language"), "en");
    assert.equal(
      fallbackMarkdown.headers.get("link"),
      '<https://skinsrestorer.net/docs/development>; rel="canonical"',
    );
  }

  const docs = yield* page("/docs/installation");
  assert.ok(docs.includes("<title>Install SkinsRestorer</title>"));
  assert.ok(
    docs.includes("https://skinsrestorer.net/docs-og/installation/image.png"),
  );
  assert.ok(docs.includes("discord:component-embed"));

  for (const path of ["/docs.mdx", "/docs/installation.mdx"]) {
    const response = yield* request(path);
    assert.equal(response.status, 200, path);
    assert.match(
      response.headers.get("content-type") ?? "",
      /text\/markdown/u,
      path,
    );
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=3600",
      path,
    );
    // Copied Markdown links absolutely, so it works outside the site.
    const markdown = yield* text(response);
    assert.ok(markdown.includes(`\nSkinsRestorer: ${version}\n`), path);
    assert.match(markdown, /^# .+\nURL: https:\/\/skinsrestorer\.net\/docs/u);
    const head = yield* request(path, { method: "HEAD" });
    assert.equal(head.status, 200, `HEAD ${path}`);
    const headBody = yield* text(head);
    assert.equal(headBody, "");
  }

  const index = yield* page("/llms.txt");
  assert.ok(index.includes("/docs/installation"));
  assert.ok(index.includes("(https://skinsrestorer.net/studio)"));
  const fullResponse = yield* request("/llms-full.txt");
  assert.equal(
    fullResponse.headers.get("cache-control"),
    "public, max-age=3600",
  );
  const full = yield* text(fullResponse);
  assert.ok(full.includes("# Install SkinsRestorer"));
  assert.ok(full.includes("Reviewed:"));
  const robots = yield* page("/robots.txt");
  assert.match(robots, /Sitemap: https:\/\/skinsrestorer.net\/sitemap.xml/u);
  const sitemapResponse = yield* request("/sitemap.xml");
  assert.equal(
    sitemapResponse.headers.get("cache-control"),
    "public, max-age=3600",
  );
  const sitemap = yield* text(sitemapResponse);
  // One URL per site page and per docs file in its own locale, so adding
  // a translation does not need a test change.
  assert.equal(
    (sitemap.match(/<url>/gu) ?? []).length,
    localizedSitePages.length + docFiles,
  );
  assert.ok(sitemap.includes('xmlns:xhtml="http://www.w3.org/1999/xhtml"'));
  assert.ok(sitemap.includes('hreflang="x-default"'));
  assert.ok(
    !sitemap.includes(
      "<loc>https://skinsrestorer.net/ru/docs/development</loc>",
    ),
  );
  assert.ok(
    sitemap.includes("<loc>https://skinsrestorer.net/docs/installation</loc>"),
  );
  assert.ok(!sitemap.includes(".mdx</loc>"));

  const search = yield* request(docsSearchUrl("en"));
  assert.ok(search.headers.has("etag"));
  const searchIndex = yield* json(search);
  assert.ok(
    typeof searchIndex === "object" &&
      searchIndex !== null &&
      "type" in searchIndex &&
      "data" in searchIndex &&
      typeof searchIndex.data === "object" &&
      searchIndex.data !== null,
  );
  assert.equal(searchIndex.type, "i18n");
  // Each locale has its own index file.
  assert.deepEqual(Record.keys(searchIndex.data), ["en"]);
  const client = createDocsSearchClient(
    "en",
    new URL(docsSearchUrl("en"), siteUrl).href,
  );
  // Search clients may answer synchronously or with a promise.
  const results = yield* Effect.promise(() =>
    Promise.resolve(client.search("skin")),
  );
  const resultPages = new Set(
    results.map((result) => result.url.split("#")[0]),
  );
  assert.ok(resultPages.size > 0 && resultPages.size <= maxSearchPages);
  assert.ok(results.every((result) => result.url.startsWith("/docs")));
  for (const [locale, query] of [
    ["ru", "скин"],
    ["es", "skin"],
    ["pt-BR", "skin"],
  ] as const) {
    assert.ok(isLocale(locale));
    const localizedClient = createDocsSearchClient(
      locale,
      new URL(docsSearchUrl(locale), siteUrl).href,
    );
    const matches = yield* Effect.promise(() =>
      Promise.resolve(localizedClient.search(query)),
    );
    assert.ok(matches.length > 0, `Search must find ${locale} pages`);
    assert.ok(
      matches.every((match) => match.url.startsWith(`/${locale}/docs`)),
    );
  }
  assert.equal(search.headers.get("x-content-type-options"), "nosniff");
  assert.equal(search.headers.get("x-frame-options"), "SAMEORIGIN");

  for (const slugs of [[], ["installation"]]) {
    const metadataPath = yield* staticDocsMetadataPath(["en", ...slugs]);
    const response = yield* request(metadataPath);
    assert.equal(response.status, 200);
    assert.ok(response.headers.has("etag"));
    const payload = yield* json(response);
    assert.ok(isSerovalJson(payload));
    const metadata = fromJSON<{
      result: { url: string; title: string; pageTree?: unknown };
    }>(payload).result;
    assert.equal(
      metadata.url,
      `/docs${slugs.length > 0 ? `/${slugs.join("/")}` : ""}`,
    );
    assert.ok(metadata.title);
    // The navigation tree has its own file per locale.
    assert.equal(metadata.pageTree, undefined);
  }
  const tree = yield* request(docsTreeUrl("ru"));
  assert.equal(tree.status, 200);
  const treeText = yield* text(tree.clone());
  yield* json(tree);
  assert.ok(treeText.includes("/ru/docs"));

  const embed = yield* request("/discord-embed/installation");
  assert.equal(embed.status, 200);
  assert.match(embed.headers.get("content-type") ?? "", /application\/json/u);
  const embedText = yield* text(embed.clone());
  yield* json(embed);
  assert.ok(embedText.includes("Install SkinsRestorer"));
  const image = yield* request("/docs-og/installation/image.png");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  const bytes = yield* readTestBody(() => image.arrayBuffer());
  const png = new DataView(bytes);
  assert.equal(png.getUint32(16), 1200);
  assert.equal(png.getUint32(20), 630);

  for (const [path, status, destination] of [
    ["/install?from=test", 307, "/docs/installation?from=test"],
    ["/editor?texture=abc", 308, "/studio?texture=abc"],
    ["/ru/editor", 308, "/ru/studio"],
    ["/docs/features/skin-url", 308, "/docs/features/skin-upload"],
    ["/docs/features/skin-url.mdx", 308, "/docs/features/skin-upload.mdx"],
    ["/llms.mdx/installation", 308, "/docs/installation.mdx"],
  ] as const) {
    const response = yield* request(path, { redirect: "manual" });
    assert.equal(response.status, status, path);
    assert.equal(
      response.headers.get("location"),
      new URL(destination, siteUrl).href,
    );
  }

  for (const path of [
    "/de/upload",
    "/ru/docs/not-a-page",
    "/de/docs/installation.mdx",
    "/not-a-page",
    "/docs/not-a-page",
    "/docs/not-a-page.mdx",
    "/discord-embed/not-a-page",
    "/docs-og/not-a-page/image.png",
  ]) {
    const response = yield* request(path);
    assert.equal(response.status, 404, path);
    yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
  }
});

(baseUrl === undefined ? effectTest.skip : effectTest)(
  "production routes preserve pages, metadata, and public endpoints",
  () =>
    Effect.gen(function* () {
      // One sitemap URL per site page and per docs file in its own locale.
      const docFiles = (yield* walkFiles("content/docs")).filter((file) =>
        file.endsWith(".mdx"),
      ).length;
      yield* checkProductionRoutes(baseUrl ?? "", docFiles);
    }),
  { layer: toolFilesLayer, timeout: 30_000 },
);
