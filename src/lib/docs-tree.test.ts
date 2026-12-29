import assert from "node:assert/strict";
import { afterEach } from "bun:test";
import { after, before } from "node:test";
import { readDocsTree } from "./docs-tree";
import { readDocsMetadata } from "./docs-metadata";
import { runHttpEffect } from "./effect-http";
import {
  failedRequest,
  untilAborted,
  fakeFetchLayer,
  never,
  withFetch,
} from "@/test/fakes";
import { toJson } from "@/test/json";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { effectTest } from "@/tests/effect-test";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

// The browser resolves the navigation tree and page URLs against the document.
before(() => {
  Object.defineProperty(globalThis, "location", {
    value: new URL("https://skinsrestorer.net/docs"),
    configurable: true,
  });
});
after(() => {
  Reflect.deleteProperty(globalThis, "location");
});

function serve(
  respond: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const requested: string[] = [];
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      requested.push(url);
      return respond(url, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  return requested;
}

const tree = {
  $fumadocs_loader: "page-tree",
  data: toJson({ name: "Docs", children: [] }),
};

effectTest("reads the tree file of the requested locale", () =>
  Effect.gen(function* () {
    const requested = serve(() => Promise.resolve(Response.json(tree)));
    const read = yield* Effect.promise(() => readDocsTree("pt-BR"));
    assert.deepEqual(read, tree);
    assert.deepEqual(requested, [
      "https://skinsrestorer.net/api/docs-tree/pt-BR",
    ]);
  }),
);

effectTest(
  "a missing tree file fails instead of rendering an empty sidebar",
  () =>
    Effect.gen(function* () {
      serve(() =>
        Promise.resolve(new Response("<!doctype html>", { status: 404 })),
      );
      yield* Effect.promise(() => assert.rejects(readDocsTree("en")));
      serve(() => Promise.resolve(Response.json(tree, { status: 503 })));
      yield* Effect.promise(() =>
        assert.rejects(readDocsTree("en"), { _tag: "DocsTreeLoadError" }),
      );
    }),
);

effectTest("a response that is not a page tree fails", () =>
  Effect.gen(function* () {
    serve(() => Promise.resolve(Response.json({ type: "i18n", data: {} })));
    yield* Effect.promise(() => assert.rejects(readDocsTree("en")));
    serve(() =>
      Promise.resolve(
        Response.json({ $fumadocs_loader: "page-tree", data: "{" }),
      ),
    );
    yield* Effect.promise(() => assert.rejects(readDocsTree("en")));
  }),
);

/** Navigate away while the first request is in flight. */
function supersededRead(load: (signal: AbortSignal) => Promise<unknown>) {
  const controller = new AbortController();
  const requests = serve((_url, init) => {
    controller.abort();
    return untilAborted(init?.signal);
  });
  return { requests, pending: load(controller.signal) };
}

effectTest("a superseded navigation cancels the tree read", () =>
  Effect.gen(function* () {
    const { pending, requests } = supersededRead((signal) =>
      readDocsTree("ru", signal),
    );
    yield* Effect.promise(() =>
      assert.rejects(pending, { name: "AbortError" }),
    );
    assert.equal(requests.length, 1);
  }),
);

const readPage = (signal?: AbortSignal) =>
  runHttpEffect(readDocsMetadata("es", ["installation", "fabric"]), signal);

effectTest("only a missing metadata file means a missing page", () =>
  Effect.gen(function* () {
    const missing = serve(() =>
      Promise.resolve(new Response("<p>Missing</p>", { status: 404 })),
    );
    const page = yield* Effect.promise(() => readPage());
    assert.equal(page, undefined);
    assert.deepEqual(missing, [
      "https://skinsrestorer.net/api/docs-page/es/installation/fabric.json",
    ]);

    for (const response of [
      new Response("<p>Try later</p>", {
        status: 503,
        headers: { "Retry-After": "45" },
      }),
      new Response("<p>Bad response</p>"),
      Response.json({ url: "/es/docs/installation/fabric" }),
    ]) {
      const requests = serve(() => Promise.resolve(response));
      yield* Effect.promise(() =>
        assert.rejects(readPage(), { status: response.status }),
      );
      assert.equal(requests.length, 1);
    }
  }),
);

effectTest(
  "a dropped metadata read retries once and preserves a later outage",
  () =>
    Effect.gen(function* () {
      let first = true;
      const requests = serve(() => {
        if (first) {
          first = false;
          return failedRequest(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(
          new Response("<p>Unavailable</p>", { status: 503 }),
        );
      });
      yield* Effect.promise(() => assert.rejects(readPage(), { status: 503 }));
      assert.equal(requests.length, 2);
      assert.equal(requests[0], requests[1]);
    }),
);

effectTest("a superseded metadata read stops without another request", () =>
  Effect.gen(function* () {
    const { requests, pending } = supersededRead(readPage);
    yield* Effect.promise(() =>
      assert.rejects(pending, { name: "AbortError" }),
    );
    assert.equal(requests.length, 1);
  }),
);

effectTest("a dropped sidebar request retries once and restores the tree", () =>
  Effect.gen(function* () {
    let first = true;
    const requests = serve(() => {
      if (first) {
        first = false;
        return failedRequest(new TypeError("Failed to fetch"));
      }
      return Promise.resolve(Response.json(tree));
    });
    const read = yield* Effect.promise(() => readDocsTree("en"));
    assert.deepEqual(read, tree);
    assert.equal(requests.length, 2);
  }),
);

effectTest(
  "metadata retries a timed-out GET once, then respects the response",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const pending = yield* readDocsMetadata("es", ["installation"]).pipe(
        withFetch({
          fetch: () =>
            ++calls === 1
              ? never()
              : Promise.resolve(new Response(null, { status: 404 })),
        }),
        Effect.forkChild,
      );
      yield* TestClock.adjust(10_250);
      const page = yield* Fiber.join(pending);
      assert.equal(page, undefined);
      assert.equal(calls, 2);
    }),
  { layer: fakeFetchLayer, testServices: true },
);
