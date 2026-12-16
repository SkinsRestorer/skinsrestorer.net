import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Array as Arr,
  Cause,
  Effect,
  Exit,
  Fiber,
  type Layer,
  Order,
  Schema,
  type Scope,
} from "effect";
import { IDBFactory } from "fake-indexeddb";
import { encodePngSync } from "./png";
import { createTemplate, exportSkinPng, pixelOffset } from "./skin-document";
import {
  createLibraryClient,
  migrateLegacyDraft,
  type LibraryClient,
} from "./skin-library-client";
import { DRAFT_KEY } from "./skin-draft";
import {
  LIBRARY_DB,
  prepareSkinContent,
  SkinChangedError,
  SkinLibrary,
  SkinLibraryError,
  SkinNotFoundError,
  copyName,
  skinFileName,
  MAX_SKIN_NAME_LENGTH,
  skinLibraryLayer,
  type LibraryChannel,
  type SkinContent,
} from "./skin-library";
import type { SkinVariant } from "./skin";
import {
  failedRequest,
  blockedIndexedDb,
  memoryStorage,
  mockFetch,
} from "@/test/fakes";
import { legacyDraftJson } from "@/test/skins";
import { readTestBody, effectTest } from "@/tests/effect-test";
import { toJson } from "@/test/json";

/** Open a library client that closes when the test ends. */
const openClient = (
  layer: Layer.Layer<SkinLibrary, SkinLibraryError>,
): Effect.Effect<LibraryClient, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => createLibraryClient(layer)),
    (client) => client.dispose,
  );

/** Tabs in one browser share the factory and a broadcast bus. */
function browser() {
  const factory = new IDBFactory();
  const tabs = new Set<(data: unknown) => void>();
  const channel = (): LibraryChannel => {
    let listener: ((event: { readonly data?: unknown }) => void) | undefined;
    const receive = (data: unknown) => listener?.({ data });
    tabs.add(receive);
    return {
      postMessage: (data) => {
        for (const tab of tabs)
          if (tab !== receive)
            queueMicrotask(() => {
              tab(data);
            });
      },
      addEventListener: (_type, next) => {
        listener = next;
      },
      close: () => void tabs.delete(receive),
    };
  };
  let ids = 0;
  const tab = (factoryOverride: Pick<IDBFactory, "open"> = factory) =>
    openClient(
      skinLibraryLayer({
        factory: factoryOverride,
        channel,
        id: () => `id-${++ids}`,
      }),
    );
  return { factory, tab };
}

const runIn = <A, E>(
  client: LibraryClient,
  f: (library: SkinLibrary["Service"]) => Effect.Effect<A, E>,
) =>
  client.run(
    Effect.gen(function* () {
      const library = yield* SkinLibrary;
      return yield* f(library);
    }),
  );

function skinPng(seed: number, variant: SkinVariant = "classic") {
  const document = createTemplate(variant);
  document.pixels.set([seed, 2, 3, 255], pixelOffset(8, 8));
  return exportSkinPng(document.pixels).pipe(
    Effect.map((png) => new Blob([png], { type: "image/png" })),
  );
}

const prepare = (blob: Blob, variant?: SkinVariant) =>
  prepareSkinContent(blob, variant);

const bytes = (blob: Blob) =>
  readTestBody(() => blob.arrayBuffer()).pipe(
    Effect.map((buffer) => new Uint8Array(buffer)),
  );

function addSkin(client: LibraryClient, content: SkinContent, name = "Harbor") {
  return runIn(client, (library) =>
    library.add({ name, content, source: { kind: "file" } }, { dedupe: true }),
  );
}

/**
 * Wait until queued tasks, such as broadcasts to other tabs, have run. Bun runs
 * a 0 ms timer after 1 ms.
 */
const nextTask = () => Effect.sleep(1);

/** The error of an effect that must fail. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect);

effectTest(
  "prepares exact bytes, hashes, and canonical keys outside transactions",
  () =>
    Effect.gen(function* () {
      const png = yield* skinPng(1);
      const content = yield* prepare(png);
      const contentBytes = yield* bytes(content.png);
      const skinBytes = yield* bytes(png);
      assert.deepEqual(contentBytes, skinBytes);
      assert.match(content.hash, /^[0-9a-f]{64}$/u);
      assert.equal(content.variant, "classic");
      // The model is part of the identity: the same pixels as slim are another skin.
      const slim = yield* prepare(png, "slim");
      assert.equal(slim.pixelKey, content.pixelKey);
      assert.notEqual(slim.key, content.key);
      // The same pixels in another PNG encoding have the same canonical key.
      const document = createTemplate("classic");
      document.pixels.set([1, 2, 3, 255], pixelOffset(8, 8));
      const otherPng = yield* Effect.fromResult(
        encodePngSync(document.pixels, 64, 64),
      );
      const other = yield* prepare(new Blob([otherPng]));
      assert.equal(other.pixelKey, content.pixelKey);
      // HD skins are accepted for upload and keyed by their bytes.
      const hdPng = yield* Effect.fromResult(
        encodePngSync(new Uint8ClampedArray(128 * 128 * 4), 128, 128),
      );
      const hd = yield* prepare(new Blob([hdPng]));
      assert.equal(hd.width, 128);
      assert.equal(hd.pixelKey, `file:${hd.hash}`);
    }),
);

effectTest("rejects files that are not skin PNGs or are larger than 5 MB", () =>
  Effect.gen(function* () {
    const notPng = yield* failure(prepare(new Blob(["hello"])));
    assert.ok(Schema.is(SkinLibraryError)(notPng));
    assert.equal(notPng.reason, "invalid");
    const widePng = yield* Effect.fromResult(
      encodePngSync(new Uint8ClampedArray(64 * 16 * 4), 64, 16),
    );
    const wide = yield* failure(prepare(new Blob([widePng])));
    assert.ok(Schema.is(SkinLibraryError)(wide));
    assert.match(wide.message, /64×16/u);
    const large = yield* failure(
      prepare(new Blob([new Uint8Array(5 * 1024 * 1024 + 1)])),
    );
    assert.ok(Schema.is(SkinLibraryError)(large));
    assert.match(large.message, /5 MB/u);
  }),
);

effectTest(
  "repeated imports reuse one skin, while duplicates are always new",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const client = yield* tab();
      const png = yield* skinPng(1);
      const content = yield* prepare(png);
      const first = yield* addSkin(client, content);
      const png2 = yield* skinPng(1);
      const content2 = yield* prepare(png2);
      const again = yield* addSkin(client, content2);
      assert.equal(first.created, true);
      assert.equal(again.created, false);
      assert.equal(again.skin.id, first.skin.id);
      assert.ok(again.skin.lastUsedAt >= first.skin.lastUsedAt);
      // The same pixels with the other model are a different skin.
      const png3 = yield* skinPng(1);
      const content3 = yield* prepare(png3, "slim");
      const slim = yield* addSkin(client, content3);
      assert.equal(slim.created, true);
      const copy = yield* runIn(client, (library) =>
        library.duplicate(first.skin.id),
      );
      assert.notEqual(copy.id, first.skin.id);
      assert.equal(copy.name, "Harbor copy");
      assert.equal(copy.source.copiedFrom, first.skin.id);
      assert.equal(copy.current.key, first.skin.current.key);
      const listing = yield* runIn(client, (library) => library.list);
      assert.equal(listing.skins.length, 3);
    }),
);

effectTest("skins survive a reload with the exact bytes", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const png = yield* skinPng(3);
    const client = yield* tab();
    const content = yield* prepare(png);
    const { skin } = yield* addSkin(client, content);
    const reloaded = yield* tab();
    const stored = yield* runIn(reloaded, (library) => library.get(skin.id));
    const storedBytes = yield* bytes(stored.current.png);
    const skinBytes = yield* bytes(png);
    assert.deepEqual(storedBytes, skinBytes);
    const originalBytes = yield* bytes(stored.original.png);
    const skinBytes2 = yield* bytes(png);
    assert.deepEqual(originalBytes, skinBytes2);
  }),
);

effectTest(
  "save keeps the original, and revert restores its bytes and model",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const client = yield* tab();
      const png2 = yield* skinPng(1);
      const original = yield* prepare(png2);
      const { skin } = yield* addSkin(client, original);
      const png3 = yield* skinPng(9);
      const edited = yield* prepare(png3, "slim");
      const saved = yield* runIn(client, (library) =>
        library.commitSession({
          sessionId: "s1",
          skinId: skin.id,
          baseRevision: skin.revision,
          content: edited,
          replace: false,
        }),
      );
      assert.equal(saved.current.hash, edited.hash);
      assert.equal(saved.current.variant, "slim");
      assert.equal(saved.original.hash, original.hash);
      assert.equal(saved.revision, skin.revision + 1);
      const { skin: reverted, previous } = yield* runIn(client, (library) =>
        library.revert(skin.id),
      );
      const revertedBytes = yield* bytes(reverted.current.png);
      const originalBytes = yield* bytes(original.png);
      assert.deepEqual(revertedBytes, originalBytes);
      assert.equal(reverted.current.variant, "classic");
      assert.equal(previous.hash, edited.hash);
      const undone = yield* runIn(client, (library) =>
        library.setContent(skin.id, previous),
      );
      assert.equal(undone.current.variant, "slim");
      assert.ok(undone.revision > reverted.revision);
    }),
);

effectTest("save as copy leaves the source byte-identical", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const client = yield* tab();
    const png = yield* skinPng(1);
    const content2 = yield* prepare(png);
    const { skin } = yield* addSkin(client, content2);
    yield* runIn(client, (library) =>
      library.saveSession({
        id: "s1",
        skinId: skin.id,
        baseRevision: skin.revision,
        name: skin.name,
        png: new Blob([]),
        variant: "classic",
        updatedAt: 1,
      }),
    );
    const copy = yield* runIn(client, (library) =>
      library.createFromSession({
        sessionId: "s1",
        skin: {
          name: "Harbor copy",
          content: { ...skin.current, variant: "slim" },
          source: { kind: "copy", copiedFrom: skin.id },
        },
      }),
    );
    const listing = yield* runIn(client, (library) => library.list);
    const source = yield* Effect.fromNullishOr(
      listing.skins.find((entry) => entry.id === skin.id),
    );
    assert.notEqual(copy.id, skin.id);
    assert.equal(source.revision, skin.revision);
    const sourceBytes = yield* bytes(source.current.png);
    const skinBytes = yield* bytes(png);
    assert.deepEqual(sourceBytes, skinBytes);
    assert.equal(listing.sessions.length, 0);
  }),
);

effectTest(
  "two tabs keep separate drafts and saves conflict on pixels and on model",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const a = yield* tab();
      const b = yield* tab();
      const png3 = yield* skinPng(1);
      const content2 = yield* prepare(png3);
      const { skin } = yield* addSkin(a, content2);
      const draft = (id: string, seed: number) =>
        skinPng(seed).pipe(
          Effect.map((png) => ({
            id,
            skinId: skin.id,
            baseRevision: skin.revision,
            name: skin.name,
            png,
            variant: "classic" as const,
            updatedAt: seed,
          })),
        );
      const draftA = yield* draft("a", 2);
      const draftB = yield* draft("b", 3);
      yield* runIn(a, (library) => library.saveSession(draftA));
      yield* runIn(b, (library) => library.saveSession(draftB));
      const both = yield* runIn(b, (library) => library.list);
      assert.deepEqual(
        Arr.sort(
          both.sessions.map((session) => session.id),
          Order.String,
        ),
        ["a", "b"],
      );

      // Tab B changes only the model. Tab A's save must not silently win.
      yield* runIn(b, (library) => library.setVariant(skin.id, "slim"));
      const png2 = yield* skinPng(2);
      const content = yield* prepare(png2);
      const conflict = yield* failure(
        runIn(a, (library) =>
          library.commitSession({
            sessionId: "a",
            skinId: skin.id,
            baseRevision: skin.revision,
            content,
            replace: false,
          }),
        ),
      );
      assert.ok(Schema.is(SkinChangedError)(conflict));
      assert.equal(conflict.skin.current.variant, "slim");
      // The failed save left tab A's draft in place.
      const after = yield* runIn(a, (library) => library.list);
      assert.equal(after.sessions.length, 2);
      // Replace is an explicit choice.
      const replaced = yield* runIn(a, (library) =>
        library.commitSession({
          sessionId: "a",
          skinId: skin.id,
          baseRevision: skin.revision,
          content,
          replace: true,
        }),
      );
      assert.equal(replaced.current.hash, content.hash);
      const final = yield* runIn(b, (library) => library.list);
      assert.deepEqual(
        final.sessions.map((session) => session.id),
        ["b"],
      );
    }),
);

effectTest("a recovered draft moves to a new session owned by the editor", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const client = yield* tab();
    const png = yield* skinPng(4);
    const old = {
      id: "old",
      name: "Harbor",
      png,
      variant: "slim" as const,
      updatedAt: 1,
    };
    yield* runIn(client, (library) => library.saveSession(old));
    yield* runIn(client, (library) =>
      library.continueSession("old", { ...old, id: "new", updatedAt: 2 }),
    );
    const listing = yield* runIn(client, (library) => library.list);
    assert.deepEqual(
      listing.sessions.map((session) => session.id),
      ["new"],
    );
    const missing = yield* failure(
      runIn(client, (library) =>
        library.continueSession("old", { ...old, id: "x" }),
      ),
    );
    assert.ok(Schema.is(SkinNotFoundError)(missing));
  }),
);

effectTest("removing a skin removes its sessions, and undo restores both", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const a = yield* tab();
    const b = yield* tab();
    const png2 = yield* skinPng(1);
    const content2 = yield* prepare(png2);
    const { skin } = yield* addSkin(a, content2);
    const draftPng = yield* skinPng(2);
    yield* runIn(a, (library) =>
      library.saveSession({
        id: "s1",
        skinId: skin.id,
        baseRevision: skin.revision,
        name: skin.name,
        png: draftPng,
        variant: "classic",
        updatedAt: 1,
      }),
    );
    const removed = yield* runIn(b, (library) => library.remove(skin.id));
    assert.equal(removed.sessions.length, 1);
    // The editor in tab A can no longer save into the removed skin.
    const missing = yield* failure(
      runIn(a, (library) =>
        library.commitSession({
          sessionId: "s1",
          skinId: skin.id,
          baseRevision: skin.revision,
          content: skin.current,
          replace: false,
        }),
      ),
    );
    assert.ok(Schema.is(SkinNotFoundError)(missing));
    yield* runIn(b, (library) => library.restore(removed));
    const listing = yield* runIn(a, (library) => library.list);
    assert.equal(listing.skins[0]?.id, skin.id);
    assert.equal(listing.sessions[0]?.id, "s1");
  }),
);

effectTest("other tabs are told about committed changes", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const a = yield* tab();
    const b = yield* tab();
    yield* runIn(b, (library) => library.list);
    const events: string[] = [];
    const stop = b.subscribe((event) => {
      events.push(event.type);
    });
    yield* nextTask();
    const png = yield* skinPng(1);
    const content = yield* prepare(png);
    yield* addSkin(a, content);
    yield* nextTask();
    stop();
    assert.deepEqual(events, ["changed"]);
  }),
);

effectTest(
  "draft writes send a sessions event that skin lists can ignore",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const a = yield* tab();
      const b = yield* tab();
      yield* runIn(b, (library) => library.list);
      const local: string[] = [];
      const remote: string[] = [];
      const stopA = a.subscribe((event) => {
        local.push(event.type);
      });
      const stopB = b.subscribe((event) => {
        remote.push(event.type);
      });
      yield* nextTask();
      const png2 = yield* skinPng(1);
      const { png } = yield* prepare(png2);
      const draft = {
        id: "s1",
        name: "Draft",
        png,
        variant: "classic" as const,
        updatedAt: 1,
      };
      yield* runIn(a, (library) => library.saveSession(draft));
      yield* runIn(a, (library) =>
        library.continueSession("s1", { ...draft, id: "s2" }),
      );
      yield* runIn(a, (library) => library.deleteSession("s2"));
      yield* nextTask();
      stopA();
      stopB();
      assert.deepEqual(local, ["sessions", "sessions", "sessions"]);
      assert.deepEqual(remote, ["sessions", "sessions", "sessions"]);
    }),
);

effectTest("a message from an older page counts as a change to skins", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    let deliver: ((event: { readonly data?: unknown }) => void) | undefined;
    const client = yield* openClient(
      skinLibraryLayer({
        factory: new IDBFactory(),
        channel: () => ({
          postMessage: () => {},
          addEventListener: (_type, next) => {
            deliver = next;
          },
          close: () => {},
        }),
      }),
    );
    yield* runIn(client, (library) => library.list);
    const stop = client.subscribe((event) => {
      events.push(event.type);
    });
    yield* nextTask();
    deliver?.({ data: undefined });
    deliver?.({ data: { type: "sessions" } });
    stop();
    assert.deepEqual(events, ["changed", "sessions"]);
  }),
);

effectTest(
  "damaged records are reported and can be removed, never overwritten",
  () =>
    Effect.gen(function* () {
      const { factory, tab } = browser();
      const client = yield* tab();
      const png = yield* skinPng(1);
      const content = yield* prepare(png);
      yield* addSkin(client, content);
      yield* Effect.callback<undefined, Cause.UnknownError>((resume) => {
        const open = factory.open(LIBRARY_DB);
        open.onsuccess = () => {
          const tx = open.result.transaction("skins", "readwrite");
          tx.objectStore("skins").put({ id: "broken", name: 5 });
          tx.oncomplete = () => {
            open.result.close();
            resume(Effect.undefined);
          };
          tx.addEventListener("error", () => {
            resume(
              Effect.fail(
                new Cause.UnknownError(
                  tx.error,
                  "The IndexedDB transaction failed.",
                ),
              ),
            );
          });
        };
      });
      const listing = yield* runIn(client, (library) => library.list);
      assert.equal(listing.skins.length, 1);
      assert.deepEqual(listing.damaged, [{ store: "skins", key: "broken" }]);
      const damaged = yield* failure(
        runIn(client, (library) => library.get("broken")),
      );
      assert.ok(Schema.is(SkinLibraryError)(damaged));
      assert.equal(damaged.reason, "damaged");
      const [record] = listing.damaged;
      assert.ok(record);
      yield* runIn(client, (library) => library.removeDamaged(record));
      const result = yield* runIn(client, (library) => library.list);
      assert.equal(result.damaged.length, 0);
    }),
);

effectTest("unavailable, newer, and full storage fail with typed errors", () =>
  Effect.gen(function* () {
    const blocked = yield* openClient(
      skinLibraryLayer({
        factory: blockedIndexedDb,
      }),
    );
    const unavailable = yield* failure(
      runIn(blocked, (library) => library.list),
    );
    assert.ok(Schema.is(SkinLibraryError)(unavailable));
    assert.equal(unavailable.reason, "unavailable");
    const missing = yield* openClient(skinLibraryLayer({ factory: undefined }));
    const noDatabase = yield* failure(
      runIn(missing, (library) => library.list),
    );
    assert.ok(Schema.is(SkinLibraryError)(noDatabase));
    assert.equal(noDatabase.reason, "unavailable");

    const { factory, tab } = browser();
    yield* Effect.callback<undefined>((resume) => {
      const open = factory.open(LIBRARY_DB, 1000);
      open.onsuccess = () => {
        open.result.close();
        resume(Effect.undefined);
      };
    });
    const newerLibrary = yield* tab();
    const newer = yield* failure(
      runIn(newerLibrary, (library) => library.list),
    );
    assert.ok(Schema.is(SkinLibraryError)(newer));
    assert.equal(newer.reason, "newer");

    const full = browser();
    const client = yield* full.tab(quotaFactory(full.factory));
    const png = yield* skinPng(1);
    const content = yield* prepare(png);
    const error = yield* failure(addSkin(client, content));
    assert.ok(Schema.is(SkinLibraryError)(error));
    assert.equal(error.reason, "full");
    // Nothing was half written.
    const listingLibrary = yield* full.tab();
    const listing = yield* runIn(listingLibrary, (library) => library.list);
    assert.equal(listing.skins.length, 0);
  }),
);

effectTest("an interrupted write aborts its transaction", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const client = yield* tab();
    yield* runIn(client, (library) => library.list);
    const png = yield* skinPng(1);
    const content = yield* prepare(png);
    const pending = yield* Effect.forkChild(
      client.run(
        Effect.gen(function* () {
          const library = yield* SkinLibrary;
          return yield* library.add(
            { name: "Harbor", content, source: { kind: "file" } },
            { dedupe: false },
          );
        }),
      ),
      { startImmediately: true },
    );
    yield* Fiber.interrupt(pending);
    const exit = yield* Fiber.await(pending);
    assert.ok(Exit.isFailure(exit));
    const listing = yield* runIn(client, (library) => library.list);
    assert.equal(listing.skins.length, 0);
  }),
);

const recovered = {
  name: (updatedAt: number) => `Borrador recuperado ${updatedAt}`,
};

/** A draft from a later editor version. */
const newerDraft = toJson({ version: 9 });

const legacyDraft = (variant: SkinVariant = "slim") =>
  legacyDraftJson({ pixels: createTemplate("classic").pixels, variant }, 1000);

effectTest("the old editor draft migrates once, even from two tabs", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const storage = memoryStorage();
    const draft = yield* legacyDraft();
    storage.data.set(DRAFT_KEY, draft);
    const second = memoryStorage();
    const stored = yield* Effect.fromNullishOr(storage.data.get(DRAFT_KEY));
    second.data.set(DRAFT_KEY, stored);
    const client = yield* tab();
    const client2 = yield* tab();
    const [first, other] = yield* Effect.all(
      [
        migrateLegacyDraft(client, storage, recovered),
        migrateLegacyDraft(client2, second, recovered),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(Arr.sort([first.status, other.status], Order.String), [
      "migrated",
      "none",
    ]);
    assert.equal(storage.data.has(DRAFT_KEY), false);
    assert.equal(second.data.has(DRAFT_KEY), false);
    const listingLibrary = yield* tab();
    const listing = yield* runIn(listingLibrary, (library) => library.list);
    assert.equal(listing.skins.length, 1);
    assert.equal(listing.skins[0]?.source.kind, "migrated-draft");
    assert.equal(listing.skins[0].current.variant, "slim");
    assert.equal(listing.skins[0].name, "Borrador recuperado 1000");
  }),
);

effectTest(
  "migration preserves a newer legacy draft written while the old one decodes",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const client = yield* tab();
      const storage = memoryStorage();
      const before = yield* legacyDraft("classic");
      const after = yield* legacyDraft("slim");
      storage.setItem(DRAFT_KEY, before);
      const getItem = storage.getItem;
      let changed = false;
      storage.getItem = (key) => {
        const value = getItem(key);
        if (key === DRAFT_KEY && !changed) {
          changed = true;
          storage.setItem(DRAFT_KEY, after);
        }
        return value;
      };
      const migration = yield* migrateLegacyDraft(client, storage, recovered);
      assert.equal(migration.status, "migrated");
      assert.equal(storage.getItem(DRAFT_KEY), after);
      let listing = yield* runIn(client, (library) => library.list);
      assert.equal(listing.skins.length, 1);
      assert.equal(listing.skins[0]?.current.variant, "classic");
      const migration2 = yield* migrateLegacyDraft(client, storage, recovered);
      assert.equal(migration2.status, "migrated");
      assert.equal(storage.getItem(DRAFT_KEY), null);
      listing = yield* runIn(client, (library) => library.list);
      assert.equal(listing.skins.length, 2);
      assert.deepEqual(
        Arr.sort(
          listing.skins.map((skin) => skin.current.variant),
          Order.String,
        ),
        ["classic", "slim"],
      );
    }),
);

effectTest(
  "a failed migration keeps the old draft, and damaged drafts stay",
  () =>
    Effect.gen(function* () {
      const full = browser();
      const storage = memoryStorage();
      const draft = yield* legacyDraft();
      storage.data.set(DRAFT_KEY, draft);
      const client = yield* full.tab(quotaFactory(full.factory));
      yield* failure(migrateLegacyDraft(client, storage, recovered)).pipe(
        Effect.asVoid,
      );
      assert.equal(storage.data.has(DRAFT_KEY), true);

      const { tab } = browser();
      const damaged = memoryStorage();
      damaged.data.set(DRAFT_KEY, "{not json");
      const migrationLibrary = yield* tab();
      const migration = yield* migrateLegacyDraft(
        migrationLibrary,
        damaged,
        recovered,
      );
      assert.equal(migration.status, "corrupt");
      assert.equal(damaged.data.get(DRAFT_KEY), "{not json");
      const newer = memoryStorage();
      newer.data.set(DRAFT_KEY, newerDraft);
      const migration2Library = yield* tab();
      const migration2 = yield* migrateLegacyDraft(
        migration2Library,
        newer,
        recovered,
      );
      assert.equal(migration2.status, "newer");
      assert.equal(newer.data.has(DRAFT_KEY), true);
    }),
);

effectTest("library work makes no network requests", () =>
  Effect.gen(function* () {
    const server = mockFetch(() => failedRequest(new Error("offline")));
    yield* Effect.gen(function* () {
      const { tab } = browser();
      const client = yield* tab();
      const png = yield* skinPng(1);
      const content = yield* prepare(png);
      const { skin } = yield* addSkin(client, content);
      yield* runIn(client, (library) => library.rename(skin.id, "Moss"));
      yield* runIn(client, (library) => library.duplicate(skin.id));
      yield* runIn(client, (library) => library.revert(skin.id));
      yield* runIn(client, (library) => library.remove(skin.id));
      yield* runIn(client, (library) => library.list);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          server.restore();
        }),
      ),
    );
    assert.deepEqual(server.calls, []);
  }),
);

/** Wrap a factory so every write fails like a full disk. */
function quotaFactory(factory: IDBFactory): Pick<IDBFactory, "open"> {
  return {
    open: (name: string, version?: number) => {
      const request = factory.open(name, version);
      const success = () => {
        const db = request.result;
        const transaction = db.transaction.bind(db);
        db.transaction = ((
          stores: string | string[],
          mode?: IDBTransactionMode,
          options?: IDBTransactionOptions,
        ) => {
          const tx = transaction(stores, mode, options);
          if (mode === "readwrite")
            queueMicrotask(() => {
              Object.defineProperty(tx, "error", {
                value: new DOMException("full", "QuotaExceededError"),
              });
              tx.abort();
            });
          return tx;
        }) as IDBDatabase["transaction"];
      };
      // Registered first, so it runs before the library's success listener.
      request.addEventListener("success", success);
      return request;
    },
  };
}

test("copy names count up and keep their suffix when a long name is shortened", () => {
  assert.equal(copyName("Harbor"), "Harbor copy");
  assert.equal(copyName("Harbor copy"), "Harbor copy 2");
  assert.equal(copyName("Harbor copy 2"), "Harbor copy 3");
  assert.equal(copyName("Harbor.png"), "Harbor copy");
  const long = "a".repeat(MAX_SKIN_NAME_LENGTH);
  const copy = copyName(long);
  assert.equal(copy.length, MAX_SKIN_NAME_LENGTH);
  assert.ok(copy.endsWith(" copy"));
  assert.ok(copyName(copy).endsWith(" copy 2"));
});

test("copy names use the visitor's language and count on from any language", () => {
  assert.equal(copyName("Harbor", "es"), "Harbor (copia)");
  assert.equal(copyName("Harbor (copia)", "es"), "Harbor (copia 2)");
  assert.equal(copyName("Harbor (копия 4)", "ru"), "Harbor (копия 5)");
  // A copy made in another language keeps one suffix, in this language.
  assert.equal(copyName("Harbor copy", "pt-BR"), "Harbor (cópia 2)");
  assert.equal(copyName("Harbor (copia 2)", "en"), "Harbor copy 3");
  // A name that only looks like a pattern piece stays whole.
  assert.equal(copyName("copy", "en"), "copy copy");
  assert.equal(copyName("$& copy", "en"), "$& copy 2");
  const long = "é".repeat(MAX_SKIN_NAME_LENGTH);
  const copy = copyName(long, "ru");
  assert.equal(copy.length, MAX_SKIN_NAME_LENGTH);
  assert.ok(copy.endsWith(" (копия)"));
  assert.ok(copyName(copy, "ru").endsWith(" (копия 2)"));
  const emoji = copyName("🙂".repeat(40));
  assert.ok(emoji.length <= MAX_SKIN_NAME_LENGTH);
  assert.ok(emoji.isWellFormed());
});

effectTest("duplicate names the copy in the requested language", () =>
  Effect.gen(function* () {
    const { tab } = browser();
    const client = yield* tab();
    const png = yield* skinPng(1);
    const content = yield* prepare(png);
    const first = yield* addSkin(client, content);
    const copy = yield* runIn(client, (library) =>
      library.duplicate(first.skin.id, "es"),
    );
    assert.equal(copy.name, "Harbor (copia)");
  }),
);

test("download names drop characters that file systems reject", () => {
  assert.equal(skinFileName("Harbor"), "Harbor.png");
  assert.equal(
    skinFileName(String.raw`a:b*c?"d<e>f|g/h\i`),
    "a_b_c__d_e_f_g_h_i.png",
  );
  assert.equal(skinFileName("Гавань 港口 ñ"), "Гавань 港口 ñ.png");
  assert.equal(skinFileName("Harbor. . "), "Harbor.png");
  assert.equal(skinFileName("CON"), "CON_.png");
  assert.equal(skinFileName("lpt1.txt"), "lpt1.txt_.png");
  assert.equal(skinFileName("console"), "console.png");
  assert.equal(skinFileName("a\u202Egnp.exe"), "agnp.exe.png");
  assert.equal(skinFileName("tab\tname\n"), "tabname.png");
  assert.equal(skinFileName("..."), "skin.png");
  assert.equal(skinFileName("  "), "skin.png");
});

effectTest(
  "an interrupted first call leaves the library open for later calls",
  () =>
    Effect.gen(function* () {
      const { tab } = browser();
      const client = yield* tab();
      const first = yield* Effect.forkChild(
        client.run(
          Effect.gen(function* () {
            const library = yield* SkinLibrary;
            return yield* library.list;
          }),
        ),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(first);
      const exit = yield* Fiber.await(first);
      assert.ok(Exit.isFailure(exit));
      const listing = yield* runIn(client, (library) => library.list);
      assert.equal(listing.skins.length, 0);
    }),
);
