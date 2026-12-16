import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Fiber, FiberSet, Latch, Result } from "effect";
import {
  fakeFetchLayer,
  type HttpFetch,
  untilAborted,
  withFetch,
} from "@/test/fakes";
import {
  GALLERY_URL,
  galleryPermalink,
  loadGalleryEffect,
  parseGalleryCatalog,
  searchGallery,
} from "./skin-gallery";
import { effectTest } from "@/tests/effect-test";
import { toJson } from "@/test/json";

const hash = "a".repeat(64);
const texture = `http://textures.minecraft.net/texture/${hash}`;
const entry = (id = "forest-ranger", model?: string, url = texture) => ({
  skinId: id,
  skinName: "Forest ranger",
  signature: "signed",
  value: btoa(
    toJson({
      textures: { SKIN: { url, ...(model ? { metadata: { model } } : {}) } },
    }),
  ),
});
const catalog = (...skins: unknown[]) => ({
  version: 1,
  skins,
});

/** Parse a catalog that the test expects to be valid. */
function parsed(input: unknown) {
  const result = parseGalleryCatalog(input);
  assert.ok(Result.isSuccess(result), "Rejected gallery catalog");
  return result.success;
}

test("catalog metadata supplies public IDs, HTTPS textures, names and explicit models", () => {
  assert.deepEqual(
    parsed(catalog(entry(), entry("slim-ranger", "slim"))).skins,
    [
      {
        id: "forest-ranger",
        name: "Forest ranger",
        textureUrl: texture.replace("http:", "https:"),
        variant: "classic",
      },
      {
        id: "slim-ranger",
        name: "Forest ranger",
        textureUrl: texture.replace("http:", "https:"),
        variant: "slim",
      },
    ],
  );
});

const invalidEntries = [
  entry("../other"),
  { ...entry("bad-value"), value: "invalid" },
  { ...entry("unsigned"), signature: "" },
  entry("wide-model", "wide"),
  entry("other-host", undefined, "https://example.com/skin.png"),
  entry(
    "with-user",
    undefined,
    `https://user@textures.minecraft.net/texture/${hash}`,
  ),
  { ...entry("blank-name"), skinName: " " },
  { ...entry("long-name"), skinName: "x".repeat(121) },
  { ...entry("null-name"), skinName: null },
  { skinId: "no-signature", skinName: "Ranger", value: entry().value },
  { ...entry("numeric-id"), skinId: 42 },
  null,
  "forest-ranger",
];

test("invalid and unsafe entries are skipped and counted, and the rest stay", () => {
  const result = parsed(
    catalog(entry(), ...invalidEntries, entry(), entry("slim-ranger", "slim")),
  );
  assert.deepEqual(
    result.skins.map((skin) => skin.id),
    ["forest-ranger", "slim-ranger"],
  );
  // Each invalid entry and the repeated id.
  assert.equal(result.skipped, invalidEntries.length + 1);
  assert.deepEqual(parsed(catalog()), { skins: [], skipped: 0 });
});

test("a catalog without one valid entry is rejected before images are requested", () => {
  for (const input of [
    { version: 2, skins: [] },
    catalog(...invalidEntries),
    ...invalidEntries.map((invalid) => catalog(invalid)),
  ])
    assert.ok(Result.isFailure(parseGalleryCatalog(input)));
});

test("name search matches every word without case or accent differences", () => {
  const { skins } = parsed(catalog(entry()));
  assert.equal(searchGallery(skins, "RÁNGER forest").length, 1);
  assert.equal(searchGallery(skins, "ranger blue").length, 0);
  assert.equal(searchGallery(skins, " ").length, 1);
  assert.equal(searchGallery(skins, "rang FOR").length, 1);
  const [first] = skins;
  assert.ok(first, "Missing gallery skin");
  const accented = [{ ...first, name: "Café Señor" }];
  assert.equal(searchGallery(accented, "cafe senor").length, 1);
  assert.equal(searchGallery(accented, "CAFÉ").length, 1);
});

test("gallery search ignores spaces and punctuation inside names", () => {
  const [skin] = parsed(catalog(entry())).skins;
  assert.ok(skin, "Missing gallery skin");
  const named = (name: string) => [{ ...skin, name }];
  assert.equal(searchGallery(named("Dark Knight"), "darkknight").length, 1);
  assert.equal(searchGallery(named("Dark Knight"), "dark-knight").length, 1);
  assert.equal(searchGallery(named("Dark_Knight"), "dark knight").length, 1);
  assert.equal(searchGallery(named("Spider-Man 2"), "spiderman2").length, 1);
  assert.equal(searchGallery(named("Dark Knight"), "darkness").length, 0);
  assert.equal(searchGallery(named("Dark Knight"), "-").length, 0);
});

test("gallery links preserve locale and fixed purpose without private library IDs", () => {
  assert.equal(
    galleryPermalink("forest-ranger", "en"),
    "/studio?skin=forest-ranger",
  );
  assert.equal(
    galleryPermalink("forest-ranger", "ru", "createcustom"),
    "/ru/studio?skin=forest-ranger&intent=createcustom",
  );
});

const load = (fetch: HttpFetch) =>
  loadGalleryEffect().pipe(withFetch({ fetch }));
const run = (fetch: HttpFetch) => Effect.exit(load(fetch));

effectTest(
  "catalog requests are bounded credential-free GETs with no redirects",
  () =>
    Effect.gen(function* () {
      let requests = 0;
      const result = yield* run((url, init) => {
        requests++;
        assert.equal(
          url instanceof Request ? url.url : url.toString(),
          GALLERY_URL,
        );
        assert.equal(init?.credentials, "omit");
        assert.equal(init.redirect, "error");
        assert.equal(init.body, undefined);
        return Promise.resolve(Response.json(catalog(entry())));
      });
      assert.ok(Exit.isSuccess(result));
      assert.equal(result.value.length, 1);
      assert.equal(requests, 1);
      const partial = yield* run(() =>
        Promise.resolve(
          Response.json(
            catalog(entry(), entry("../other"), {
              ...entry("null-name"),
              skinName: null,
            }),
          ),
        ),
      );
      assert.ok(Exit.isSuccess(partial));
      assert.equal(partial.value.length, 1);
      for (const response of [
        new Response("", { status: 503 }),
        Response.json(catalog(entry("../other"))),
        new Response("invalid"),
        new Response("x".repeat(2 * 1024 * 1024 + 1)),
      ]) {
        const failed = yield* run(() => Promise.resolve(response));
        assert.ok(Exit.isFailure(failed));
        assert.match(String(failed.cause), /The gallery could not be loaded/u);
      }
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "cancelling catalog loading aborts the request",
  () =>
    Effect.gen(function* () {
      const started = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      let aborted = false;
      const pending = yield* Effect.forkChild(
        load((_url, init) => {
          const signal = init?.signal;
          assert.ok(signal, "Missing request signal");
          const request = untilAborted(signal, () => {
            aborted = true;
          });
          submit(started.open);
          return request;
        }),
        { startImmediately: true },
      );
      yield* started.await;
      yield* Fiber.interrupt(pending);
      const exit = yield* Fiber.await(pending);
      assert.ok(Exit.isFailure(exit));
      assert.equal(aborted, true);
    }),
  { layer: fakeFetchLayer },
);
