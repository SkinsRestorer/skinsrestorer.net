import assert from "node:assert/strict";
import { afterEach } from "bun:test";
import { after, before } from "node:test";
import { readDocsTree } from "./docs-tree";
import { untilAborted } from "@/test/fakes";
import { toJson } from "@/test/json";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

// The browser resolves the relative tree path against the page location.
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

/** Start a read and abort it at once, as the router does on a new navigation. */
function supersededRead() {
  const controller = new AbortController();
  const read = readDocsTree("ru", controller.signal);
  controller.abort();
  return read;
}

effectTest("a superseded navigation cancels the read", () =>
  Effect.gen(function* () {
    serve((_url, init) => untilAborted(init?.signal));
    yield* Effect.promise(() =>
      assert.rejects(supersededRead(), { name: "AbortError" }),
    );
  }),
);
