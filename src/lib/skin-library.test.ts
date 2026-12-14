import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Effect, Schema } from "effect";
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
import { required } from "./utils";
import { memoryStorage, mockFetch } from "@/test/fakes";
import { legacyDraftJson } from "@/test/skins";

const clients: LibraryClient[] = [];
afterEach(async () => {
  await Promise.all(
    clients.splice(0).map((client) => Effect.runPromise(client.dispose)),
  );
});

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
  const tab = (factoryOverride: Pick<IDBFactory, "open"> = factory) => {
    const client = createLibraryClient(
      skinLibraryLayer({
        factory: factoryOverride,
        channel,
        id: () => `id-${++ids}`,
      }),
    );
    clients.push(client);
    return client;
  };
  return { factory, tab };
}

const runIn = <A, E>(
  client: LibraryClient,
  f: (library: SkinLibrary["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    client.run(
      Effect.gen(function* () {
        const library = yield* SkinLibrary;
        return yield* f(library);
      }),
    ),
  );

async function skinPng(seed: number, variant: SkinVariant = "classic") {
  const document = createTemplate(variant);
  document.pixels.set([seed, 2, 3, 255], pixelOffset(8, 8));
  return new Blob([await Effect.runPromise(exportSkinPng(document.pixels))], {
    type: "image/png",
  });
}

const prepare = (blob: Blob, variant?: SkinVariant) =>
  Effect.runPromise(prepareSkinContent(blob, variant));

async function bytes(blob: Blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

async function addSkin(
  client: LibraryClient,
  content: SkinContent,
  name = "Harbor",
) {
  return runIn(client, (library) =>
    library.add({ name, content, source: { kind: "file" } }, { dedupe: true }),
  );
}

/** Wait until queued microtasks, such as broadcasts to other tabs, have run. */
const nextTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (cause) {
    return cause;
  }
  return assert.fail("expected a failure");
}

test("prepares exact bytes, hashes, and canonical keys outside transactions", async () => {
  const png = await skinPng(1);
  const content = await prepare(png);
  assert.deepEqual(await bytes(content.png), await bytes(png));
  assert.match(content.hash, /^[0-9a-f]{64}$/u);
  assert.equal(content.variant, "classic");
  // The model is part of the identity: the same pixels as slim are another skin.
  const slim = await prepare(png, "slim");
  assert.equal(slim.pixelKey, content.pixelKey);
  assert.notEqual(slim.key, content.key);
  // The same pixels in another PNG encoding have the same canonical key.
  const document = createTemplate("classic");
  document.pixels.set([1, 2, 3, 255], pixelOffset(8, 8));
  const other = await prepare(
    new Blob([encodePngSync(document.pixels, 64, 64)]),
  );
  assert.equal(other.pixelKey, content.pixelKey);
  // HD skins are accepted for upload and keyed by their bytes.
  const hd = await prepare(
    new Blob([encodePngSync(new Uint8ClampedArray(128 * 128 * 4), 128, 128)]),
  );
  assert.equal(hd.width, 128);
  assert.equal(hd.pixelKey, `file:${hd.hash}`);
});

test("rejects files that are not skin PNGs or are larger than 5 MB", async () => {
  const notPng = await failure(prepare(new Blob(["hello"])));
  assert.ok(Schema.is(SkinLibraryError)(notPng));
  assert.equal(notPng.reason, "invalid");
  const wide = await failure(
    prepare(
      new Blob([encodePngSync(new Uint8ClampedArray(64 * 16 * 4), 64, 16)]),
    ),
  );
  assert.ok(Schema.is(SkinLibraryError)(wide));
  assert.match(wide.message, /64×16/u);
  const large = await failure(
    prepare(new Blob([new Uint8Array(5 * 1024 * 1024 + 1)])),
  );
  assert.ok(Schema.is(SkinLibraryError)(large));
  assert.match(large.message, /5 MB/u);
});

test("repeated imports reuse one skin, while duplicates are always new", async () => {
  const { tab } = browser();
  const client = tab();
  const content = await prepare(await skinPng(1));
  const first = await addSkin(client, content);
  const again = await addSkin(client, await prepare(await skinPng(1)));
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.skin.id, first.skin.id);
  assert.ok(again.skin.lastUsedAt >= first.skin.lastUsedAt);
  // The same pixels with the other model are a different skin.
  const slim = await addSkin(client, await prepare(await skinPng(1), "slim"));
  assert.equal(slim.created, true);
  const copy = await runIn(client, (library) =>
    library.duplicate(first.skin.id),
  );
  assert.notEqual(copy.id, first.skin.id);
  assert.equal(copy.name, "Harbor copy");
  assert.equal(copy.source.copiedFrom, first.skin.id);
  assert.equal(copy.current.key, first.skin.current.key);
  const listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 3);
});

test("skins survive a reload with the exact bytes", async () => {
  const { tab } = browser();
  const png = await skinPng(3);
  const { skin } = await addSkin(tab(), await prepare(png));
  const reloaded = tab();
  const stored = await runIn(reloaded, (library) => library.get(skin.id));
  assert.deepEqual(await bytes(stored.current.png), await bytes(png));
  assert.deepEqual(await bytes(stored.original.png), await bytes(png));
});

test("save keeps the original, and revert restores its bytes and model", async () => {
  const { tab } = browser();
  const client = tab();
  const original = await prepare(await skinPng(1));
  const { skin } = await addSkin(client, original);
  const edited = await prepare(await skinPng(9), "slim");
  const saved = await runIn(client, (library) =>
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
  const { skin: reverted, previous } = await runIn(client, (library) =>
    library.revert(skin.id),
  );
  assert.deepEqual(
    await bytes(reverted.current.png),
    await bytes(original.png),
  );
  assert.equal(reverted.current.variant, "classic");
  assert.equal(previous.hash, edited.hash);
  const undone = await runIn(client, (library) =>
    library.setContent(skin.id, previous),
  );
  assert.equal(undone.current.variant, "slim");
  assert.ok(undone.revision > reverted.revision);
});

test("save as copy leaves the source byte-identical", async () => {
  const { tab } = browser();
  const client = tab();
  const png = await skinPng(1);
  const { skin } = await addSkin(client, await prepare(png));
  await runIn(client, (library) =>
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
  const copy = await runIn(client, (library) =>
    library.createFromSession({
      sessionId: "s1",
      skin: {
        name: "Harbor copy",
        content: { ...skin.current, variant: "slim" },
        source: { kind: "copy", copiedFrom: skin.id },
      },
    }),
  );
  const listing = await runIn(client, (library) => library.list);
  const source = required(
    listing.skins.find((entry) => entry.id === skin.id),
    "find result",
  );
  assert.notEqual(copy.id, skin.id);
  assert.equal(source.revision, skin.revision);
  assert.deepEqual(await bytes(source.current.png), await bytes(png));
  assert.equal(listing.sessions.length, 0);
});

test("two tabs keep separate drafts and saves conflict on pixels and on model", async () => {
  const { tab } = browser();
  const a = tab();
  const b = tab();
  const { skin } = await addSkin(a, await prepare(await skinPng(1)));
  const draft = (id: string, seed: number) =>
    skinPng(seed).then((png) => ({
      id,
      skinId: skin.id,
      baseRevision: skin.revision,
      name: skin.name,
      png,
      variant: "classic" as const,
      updatedAt: seed,
    }));
  const draftA = await draft("a", 2);
  const draftB = await draft("b", 3);
  await runIn(a, (library) => library.saveSession(draftA));
  await runIn(b, (library) => library.saveSession(draftB));
  const both = await runIn(b, (library) => library.list);
  assert.deepEqual(both.sessions.map((session) => session.id).toSorted(), [
    "a",
    "b",
  ]);

  // Tab B changes only the model. Tab A's save must not silently win.
  await runIn(b, (library) => library.setVariant(skin.id, "slim"));
  const content = await prepare(await skinPng(2));
  const conflict = await failure(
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
  const after = await runIn(a, (library) => library.list);
  assert.equal(after.sessions.length, 2);
  // Replace is an explicit choice.
  const replaced = await runIn(a, (library) =>
    library.commitSession({
      sessionId: "a",
      skinId: skin.id,
      baseRevision: skin.revision,
      content,
      replace: true,
    }),
  );
  assert.equal(replaced.current.hash, content.hash);
  const final = await runIn(b, (library) => library.list);
  assert.deepEqual(
    final.sessions.map((session) => session.id),
    ["b"],
  );
});

test("a recovered draft moves to a new session owned by the editor", async () => {
  const { tab } = browser();
  const client = tab();
  const png = await skinPng(4);
  const old = {
    id: "old",
    name: "Harbor",
    png,
    variant: "slim" as const,
    updatedAt: 1,
  };
  await runIn(client, (library) => library.saveSession(old));
  await runIn(client, (library) =>
    library.continueSession("old", { ...old, id: "new", updatedAt: 2 }),
  );
  const listing = await runIn(client, (library) => library.list);
  assert.deepEqual(
    listing.sessions.map((session) => session.id),
    ["new"],
  );
  const missing = await failure(
    runIn(client, (library) =>
      library.continueSession("old", { ...old, id: "x" }),
    ),
  );
  assert.ok(Schema.is(SkinNotFoundError)(missing));
});

test("removing a skin removes its sessions, and undo restores both", async () => {
  const { tab } = browser();
  const a = tab();
  const b = tab();
  const { skin } = await addSkin(a, await prepare(await skinPng(1)));
  const draftPng = await skinPng(2);
  await runIn(a, (library) =>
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
  const removed = await runIn(b, (library) => library.remove(skin.id));
  assert.equal(removed.sessions.length, 1);
  // The editor in tab A can no longer save into the removed skin.
  const missing = await failure(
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
  await runIn(b, (library) => library.restore(removed));
  const listing = await runIn(a, (library) => library.list);
  assert.equal(listing.skins[0]?.id, skin.id);
  assert.equal(listing.sessions[0]?.id, "s1");
});

test("other tabs are told about committed changes", async () => {
  const { tab } = browser();
  const a = tab();
  const b = tab();
  await runIn(b, (library) => library.list);
  const events: string[] = [];
  const stop = b.subscribe((event) => {
    events.push(event.type);
  });
  await nextTask();
  await addSkin(a, await prepare(await skinPng(1)));
  await nextTask();
  stop();
  assert.deepEqual(events, ["changed"]);
});

test("draft writes send a sessions event that skin lists can ignore", async () => {
  const { tab } = browser();
  const a = tab();
  const b = tab();
  await runIn(b, (library) => library.list);
  const local: string[] = [];
  const remote: string[] = [];
  const stopA = a.subscribe((event) => {
    local.push(event.type);
  });
  const stopB = b.subscribe((event) => {
    remote.push(event.type);
  });
  await nextTask();
  const { png } = await prepare(await skinPng(1));
  const draft = {
    id: "s1",
    name: "Draft",
    png,
    variant: "classic" as const,
    updatedAt: 1,
  };
  await runIn(a, (library) => library.saveSession(draft));
  await runIn(a, (library) =>
    library.continueSession("s1", { ...draft, id: "s2" }),
  );
  await runIn(a, (library) => library.deleteSession("s2"));
  await nextTask();
  stopA();
  stopB();
  assert.deepEqual(local, ["sessions", "sessions", "sessions"]);
  assert.deepEqual(remote, ["sessions", "sessions", "sessions"]);
});

test("a message from an older page counts as a change to skins", async () => {
  const events: string[] = [];
  let deliver: ((event: { readonly data?: unknown }) => void) | undefined;
  const client = createLibraryClient(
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
  clients.push(client);
  await runIn(client, (library) => library.list);
  const stop = client.subscribe((event) => {
    events.push(event.type);
  });
  await nextTask();
  deliver?.({ data: undefined });
  deliver?.({ data: { type: "sessions" } });
  stop();
  assert.deepEqual(events, ["changed", "sessions"]);
});

test("damaged records are reported and can be removed, never overwritten", async () => {
  const { factory, tab } = browser();
  const client = tab();
  await addSkin(client, await prepare(await skinPng(1)));
  await new Promise<void>((resolve, reject) => {
    const open = factory.open(LIBRARY_DB);
    open.onsuccess = () => {
      const tx = open.result.transaction("skins", "readwrite");
      tx.objectStore("skins").put({ id: "broken", name: 5 });
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
      tx.addEventListener("error", () => {
        reject(tx.error ?? new Error("The IndexedDB transaction failed."));
      });
    };
  });
  const listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 1);
  assert.deepEqual(listing.damaged, [{ store: "skins", key: "broken" }]);
  const damaged = await failure(
    runIn(client, (library) => library.get("broken")),
  );
  assert.ok(Schema.is(SkinLibraryError)(damaged));
  assert.equal(damaged.reason, "damaged");
  const [record] = listing.damaged;
  assert.ok(record);
  await runIn(client, (library) => library.removeDamaged(record));
  assert.equal(
    (await runIn(client, (library) => library.list)).damaged.length,
    0,
  );
});

test("unavailable, newer, and full storage fail with typed errors", async () => {
  const blocked = createLibraryClient(
    skinLibraryLayer({
      factory: {
        open: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      },
    }),
  );
  clients.push(blocked);
  const unavailable = await failure(runIn(blocked, (library) => library.list));
  assert.ok(Schema.is(SkinLibraryError)(unavailable));
  assert.equal(unavailable.reason, "unavailable");

  const { factory, tab } = browser();
  await new Promise<void>((resolve) => {
    const open = factory.open(LIBRARY_DB, 1000);
    open.onsuccess = () => {
      open.result.close();
      resolve();
    };
  });
  const newer = await failure(runIn(tab(), (library) => library.list));
  assert.ok(Schema.is(SkinLibraryError)(newer));
  assert.equal(newer.reason, "newer");

  const full = browser();
  const client = full.tab(quotaFactory(full.factory));
  const error = await failure(addSkin(client, await prepare(await skinPng(1))));
  assert.ok(Schema.is(SkinLibraryError)(error));
  assert.equal(error.reason, "full");
  // Nothing was half written.
  const listing = await runIn(full.tab(), (library) => library.list);
  assert.equal(listing.skins.length, 0);
});

test("an interrupted write aborts its transaction", async () => {
  const { tab } = browser();
  const client = tab();
  await runIn(client, (library) => library.list);
  const content = await prepare(await skinPng(1));
  const controller = new AbortController();
  const pending = Effect.runPromise(
    client.run(
      Effect.gen(function* () {
        const library = yield* SkinLibrary;
        return yield* library.add(
          { name: "Harbor", content, source: { kind: "file" } },
          { dedupe: false },
        );
      }),
    ),
    { signal: controller.signal },
  );
  controller.abort();
  await failure(pending);
  const listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 0);
});

const recovered = {
  name: (updatedAt: number) => `Borrador recuperado ${updatedAt}`,
};

const legacyDraft = (variant: SkinVariant = "slim") =>
  legacyDraftJson({ pixels: createTemplate("classic").pixels, variant }, 1000);

test("the old editor draft migrates once, even from two tabs", async () => {
  const { tab } = browser();
  const storage = memoryStorage();
  storage.data.set(DRAFT_KEY, legacyDraft());
  const second = memoryStorage();
  second.data.set(
    DRAFT_KEY,
    required(storage.data.get(DRAFT_KEY), "get result"),
  );
  const [first, other] = await Promise.all([
    Effect.runPromise(migrateLegacyDraft(tab(), storage, recovered)),
    Effect.runPromise(migrateLegacyDraft(tab(), second, recovered)),
  ]);
  assert.deepEqual([first.status, other.status].toSorted(), [
    "migrated",
    "none",
  ]);
  assert.equal(storage.data.has(DRAFT_KEY), false);
  assert.equal(second.data.has(DRAFT_KEY), false);
  const listing = await runIn(tab(), (library) => library.list);
  assert.equal(listing.skins.length, 1);
  assert.equal(listing.skins[0]?.source.kind, "migrated-draft");
  assert.equal(listing.skins[0].current.variant, "slim");
  assert.equal(listing.skins[0].name, "Borrador recuperado 1000");
});

test("migration preserves a newer legacy draft written while the old one decodes", async () => {
  const { tab } = browser();
  const client = tab();
  const storage = memoryStorage();
  const before = legacyDraft("classic");
  const after = legacyDraft("slim");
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
  assert.equal(
    (await Effect.runPromise(migrateLegacyDraft(client, storage, recovered)))
      .status,
    "migrated",
  );
  assert.equal(storage.getItem(DRAFT_KEY), after);
  let listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 1);
  assert.equal(listing.skins[0]?.current.variant, "classic");
  assert.equal(
    (await Effect.runPromise(migrateLegacyDraft(client, storage, recovered)))
      .status,
    "migrated",
  );
  assert.equal(storage.getItem(DRAFT_KEY), null);
  listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 2);
  assert.deepEqual(
    listing.skins.map((skin) => skin.current.variant).toSorted(),
    ["classic", "slim"],
  );
});

test("a failed migration keeps the old draft, and damaged drafts stay", async () => {
  const full = browser();
  const storage = memoryStorage();
  storage.data.set(DRAFT_KEY, legacyDraft());
  await failure(
    migrateLegacyDraft(
      full.tab(quotaFactory(full.factory)),
      storage,
      recovered,
    ).pipe(Effect.runPromise),
  );
  assert.equal(storage.data.has(DRAFT_KEY), true);

  const { tab } = browser();
  const damaged = memoryStorage();
  damaged.data.set(DRAFT_KEY, "{not json");
  assert.equal(
    (await Effect.runPromise(migrateLegacyDraft(tab(), damaged, recovered)))
      .status,
    "corrupt",
  );
  assert.equal(damaged.data.get(DRAFT_KEY), "{not json");
  const newer = memoryStorage();
  newer.data.set(DRAFT_KEY, JSON.stringify({ version: 9 }));
  assert.equal(
    (await Effect.runPromise(migrateLegacyDraft(tab(), newer, recovered)))
      .status,
    "newer",
  );
  assert.equal(newer.data.has(DRAFT_KEY), true);
});

test("library work makes no network requests", async () => {
  const server = mockFetch(() => Promise.reject(new Error("offline")));
  try {
    const { tab } = browser();
    const client = tab();
    const { skin } = await addSkin(client, await prepare(await skinPng(1)));
    await runIn(client, (library) => library.rename(skin.id, "Moss"));
    await runIn(client, (library) => library.duplicate(skin.id));
    await runIn(client, (library) => library.revert(skin.id));
    await runIn(client, (library) => library.remove(skin.id));
    await runIn(client, (library) => library.list);
  } finally {
    server.restore();
  }
  assert.deepEqual(server.calls, []);
});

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

test("duplicate names the copy in the requested language", async () => {
  const { tab } = browser();
  const client = tab();
  const first = await addSkin(client, await prepare(await skinPng(1)));
  const copy = await runIn(client, (library) =>
    library.duplicate(first.skin.id, "es"),
  );
  assert.equal(copy.name, "Harbor (copia)");
});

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

test("an interrupted first call leaves the library open for later calls", async () => {
  const { tab } = browser();
  const client = tab();
  const controller = new AbortController();
  const first = Effect.runPromise(
    client.run(
      Effect.gen(function* () {
        const library = yield* SkinLibrary;
        return yield* library.list;
      }),
    ),
    { signal: controller.signal },
  );
  controller.abort();
  await failure(first);
  const listing = await runIn(client, (library) => library.list);
  assert.equal(listing.skins.length, 0);
});
