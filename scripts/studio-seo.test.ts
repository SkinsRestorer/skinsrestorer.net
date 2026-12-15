import assert from "node:assert/strict";
import { Config, Effect, Option, Record as Rec } from "effect";
import { readTestBody, effectTest, toPromise } from "@/tests/effect-test";
import { requestSite } from "./lib/site-request";

// Run against `bun run preview` with `bun run test:site` after building.
const baseUrl = await toPromise(
  Config.String("SITE_TEST_URL").pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
  ),
);
const siteUrl = "https://skinsrestorer.net";
const languages = ["en", "ru", "es", "pt-BR"] as const;
const entryPaths = ["/studio", "/upload", "/generator"] as const;

function localized(path: string, language: string) {
  return language === "en" ? path : `/${language}${path}`;
}

function attribute(tag: string, name: string) {
  return new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, "iu").exec(tag)?.[2];
}

function languageLinks(markup: string) {
  const links: Record<string, string | undefined> = {};
  for (const [tag] of markup.matchAll(/<(?:\w+:)?link\b[^>]*>/giu)) {
    const language = attribute(tag, "hreflang");
    if (language) links[language] = attribute(tag, "href");
  }
  return links;
}

function expectedAlternatives(path: string) {
  return {
    ...Rec.fromEntries(
      languages.map((language) => [
        language,
        siteUrl + localized(path, language),
      ]),
    ),
    "x-default": siteUrl + path,
  };
}

const request = (path: string) =>
  Effect.promise(() =>
    requestSite(new URL(path, baseUrl), { redirect: "manual" }),
  );
const text = (response: Response) => readTestBody(() => response.text());

(baseUrl ? effectTest : effectTest.skip)(
  "Studio preserves distinct localized entry pages and search metadata",
  () =>
    Effect.gen(function* () {
      const pages = yield* Effect.forEach(
        languages.flatMap((language) =>
          entryPaths.map((entry) => ({ language, entry })),
        ),
        ({ language, entry }) =>
          Effect.gen(function* () {
            const path = localized(entry, language);
            const response = yield* request(
              `${path}?skin=preview-test&intent=createcustom`,
            );
            assert.equal(response.status, 200, path);
            const html = yield* text(response);
            const head = /<head\b[^>]*>([\s\S]*?)<\/head>/iu.exec(html)?.[1];
            assert.ok(head, `Missing server-rendered head: ${path}`);
            assert.equal(
              attribute(/<html\b[^>]*>/iu.exec(html)?.[0] ?? "", "lang"),
              language,
              path,
            );
            const canonical = [...head.matchAll(/<link\b[^>]*>/giu)]
              .map(([tag]) => ({
                rel: attribute(tag, "rel"),
                href: attribute(tag, "href"),
              }))
              .filter((link) => link.rel === "canonical");
            assert.deepEqual(
              canonical,
              [{ rel: "canonical", href: siteUrl + path }],
              path,
            );
            assert.deepEqual(
              languageLinks(head),
              expectedAlternatives(entry),
              path,
            );
            const meta = new Map(
              [...head.matchAll(/<meta\b[^>]*>/giu)].map(([tag]) => [
                attribute(tag, "name") ?? attribute(tag, "property"),
                attribute(tag, "content"),
              ]),
            );
            assert.equal(meta.get("og:url"), siteUrl + path, path);
            const description = meta.get("description");
            assert.ok(description, `Missing description: ${path}`);
            const title = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(head)?.[1];
            assert.ok(title, `Missing title: ${path}`);
            return { language, entry, title, description };
          }),
        { concurrency: "unbounded" },
      );
      for (const language of languages) {
        const variants = pages.filter((page) => page.language === language);
        assert.equal(
          new Set(variants.map((page) => page.title)).size,
          entryPaths.length,
          `Entry titles must describe different tasks: ${language}`,
        );
        assert.equal(
          new Set(variants.map((page) => page.description)).size,
          entryPaths.length,
          `Entry descriptions must describe different tasks: ${language}`,
        );
      }

      const texture =
        "26c156a5a28ba3647b3de3b5bfec4d399670b1f063d6526ba201c2be01b60df5";
      for (const language of languages) {
        const response = yield* request(
          `${localized("/editor", language)}?texture=${texture}`,
        );
        assert.ok([301, 308].includes(response.status), language);
        const location = response.headers.get("location");
        assert.ok(location, language);
        const destination = new URL(location, baseUrl);
        assert.equal(destination.pathname, localized("/studio", language));
        assert.equal(destination.searchParams.get("texture"), texture);
        yield* Effect.promise(
          () => response.body?.cancel() ?? Promise.resolve(),
        );
      }

      const sitemapResponse = yield* request("/sitemap.xml");
      assert.equal(sitemapResponse.status, 200);
      const sitemap = yield* text(sitemapResponse);
      const entries = new Map(
        [...sitemap.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gu)].map(
          ([, markup = ""]) => [/<loc>(.*?)<\/loc>/u.exec(markup)?.[1], markup],
        ),
      );
      for (const language of languages) {
        for (const path of entryPaths) {
          const url = siteUrl + localized(path, language);
          const entry = entries.get(url);
          assert.ok(entry, `Missing sitemap entry: ${url}`);
          assert.deepEqual(
            languageLinks(entry),
            expectedAlternatives(path),
            url,
          );
        }
        assert.ok(!entries.has(siteUrl + localized("/editor", language)));
      }
      for (const url of entries.keys()) {
        assert.ok(url && !new URL(url).search, `Query URL in sitemap: ${url}`);
      }
    }),
  { timeout: 30_000 },
);
