import assert from "node:assert/strict";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import { TestClock } from "effect/testing";
import {
  failedRequest,
  fakeFetchLayer,
  type HttpFetch,
  withFetch,
} from "@/test/fakes";
import {
  cacheLatestRelease,
  latestReleaseEffect,
  sharedLatestReleaseEffect,
} from "./releases";
import type { SharedCache } from "./worker-cache";

const run = (fetcher: HttpFetch) =>
  latestReleaseEffect.pipe(withFetch({ fetch: fetcher }));

effectTest(
  "release reads decode GitHub data and return a safe fallback",
  () =>
    Effect.gen(function* () {
      const result = yield* run(() =>
        Promise.resolve(
          Response.json({
            html_url:
              "https://github.com/SkinsRestorer/SkinsRestorer/releases/tag/15.12.6",
            tag_name: "15.12.6",
          }),
        ),
      );
      assert.equal(result?.tag_name, "15.12.6");
      const unavailable = yield* run(() =>
        Promise.resolve(
          Response.json({ message: "Unavailable" }, { status: 503 }),
        ),
      );
      assert.equal(unavailable, null);
      const offline = yield* run(() => failedRequest(new Error("offline")));
      assert.equal(offline, null);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "release reads identify the site to the GitHub API",
  () =>
    Effect.gen(function* () {
      const requests: Headers[] = [];
      yield* run((_url, init) => {
        requests.push(new Headers(init?.headers));
        return Promise.resolve(Response.json({}, { status: 403 }));
      });
      const headers = yield* Effect.fromNullishOr(requests[0]);
      assert.equal(headers.get("User-Agent"), "skinsrestorer.net");
      assert.equal(headers.get("Accept"), "application/vnd.github+json");
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "release reads share a result for 120 seconds before refreshing",
  () =>
    Effect.gen(function* () {
      let requests = 0;
      const cachedLatestReleaseEffect = cacheLatestRelease(() => undefined);
      yield* Effect.gen(function* () {
        const first = yield* cachedLatestReleaseEffect;
        const second = yield* cachedLatestReleaseEffect;
        assert.equal(first?.tag_name, "release-1");
        assert.deepEqual(second, first);
        assert.equal(requests, 1);
        yield* TestClock.adjust(119_999);
        yield* cachedLatestReleaseEffect;
        assert.equal(requests, 1);
        yield* TestClock.adjust(1);
        const refreshed = yield* cachedLatestReleaseEffect;
        assert.equal(refreshed?.tag_name, "release-2");
        assert.equal(requests, 2);
      }).pipe(
        withFetch({
          fetch: () =>
            Promise.resolve(
              Response.json({
                html_url:
                  "https://github.com/SkinsRestorer/SkinsRestorer/releases/latest",
                tag_name: `release-${++requests}`,
              }),
            ),
        }),
      );
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "release reads share GitHub results through the Workers cache",
  () =>
    Effect.gen(function* () {
      const stored = new Map<string, Response>();
      const cache: SharedCache = {
        match: (key) => Promise.resolve(stored.get(key)?.clone()),
        put: (key, response) => {
          stored.set(key, response);
          return Promise.resolve();
        },
      };
      const responses = [
        Response.json({ message: "Unavailable" }, { status: 503 }),
        Response.json({ html_url: "https://example.test", tag_name: "1.0.0" }),
      ];
      let requests = 0;
      const read = () =>
        sharedLatestReleaseEffect(cache).pipe(
          Effect.map(({ release }) => release),
          withFetch({
            fetch: () => {
              requests++;
              const next = responses.shift();
              assert.ok(next, "Missing response");
              return Promise.resolve(next);
            },
          }),
        );
      // A failed read is not stored, so the next isolate asks GitHub again.
      const release2 = yield* read();
      assert.equal(release2, null);
      assert.equal(stored.size, 0);
      const release3 = yield* read();
      assert.equal(release3?.tag_name, "1.0.0");
      const cached = yield* Effect.fromNullishOr(stored.values().next().value);
      assert.equal(cached.headers.get("Cache-Control"), "public, max-age=120");
      const release4 = yield* read();
      assert.equal(release4?.tag_name, "1.0.0");
      assert.equal(requests, 2);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "release reads fall back to GitHub when the Workers cache fails",
  () =>
    Effect.gen(function* () {
      const caches: SharedCache[] = [
        {
          match: () => failedRequest(new Error("cache offline")),
          put: () => failedRequest(new Error("cache offline")),
        },
        {
          // A corrupt entry must not reach the page.
          match: () => Promise.resolve(new Response("{")),
          put: () => Promise.resolve(),
        },
      ];
      for (const cache of caches) {
        let requests = 0;
        const { release } = yield* sharedLatestReleaseEffect(cache).pipe(
          withFetch({
            fetch: () => {
              requests++;
              return Promise.resolve(
                Response.json({
                  html_url: "https://example.test",
                  tag_name: "2.0.0",
                }),
              );
            },
          }),
        );
        assert.equal(release?.tag_name, "2.0.0");
        assert.equal(requests, 1);
      }
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "an isolate keeps a shared release only until the shared entry expires",
  () =>
    Effect.gen(function* () {
      let entry: { release: unknown; fetchedAt: number } | undefined = {
        release: { html_url: "https://example.test", tag_name: "shared" },
        fetchedAt: 0,
      };
      const cache: SharedCache = {
        match: () => Promise.resolve(entry && Response.json(entry)),
        put: () => Promise.resolve(),
      };
      let requests = 0;
      const cachedLatestReleaseEffect = cacheLatestRelease(() => cache);
      yield* Effect.gen(function* () {
        // Another isolate stored the entry 100 seconds ago.
        yield* TestClock.adjust(100_000);
        const shared = yield* cachedLatestReleaseEffect;
        assert.equal(shared?.tag_name, "shared");
        entry = undefined;
        yield* TestClock.adjust(19_999);
        const stillShared = yield* cachedLatestReleaseEffect;
        assert.equal(stillShared?.tag_name, "shared");
        yield* TestClock.adjust(1);
        const fromGitHub = yield* cachedLatestReleaseEffect;
        assert.equal(fromGitHub?.tag_name, "github");
        assert.equal(requests, 1);
      }).pipe(
        withFetch({
          fetch: () => {
            requests++;
            return Promise.resolve(
              Response.json({
                html_url: "https://example.test",
                tag_name: "github",
              }),
            );
          },
        }),
      );
    }),
  { layer: fakeFetchLayer, testServices: true },
);
