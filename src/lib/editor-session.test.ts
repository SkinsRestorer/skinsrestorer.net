import assert from "node:assert/strict";
import { Array as Arr, Effect, Fiber, Latch, Order } from "effect";
import { IDBFactory } from "fake-indexeddb";
import {
  EditorSession,
  documentOf,
  type SessionLocks,
  type Timer,
} from "./editor-session";
import type { Locale } from "./i18n";
import { createTemplate, exportSkinPng, pixelOffset } from "./skin-document";
import { SkinEditorStore } from "./skin-editor-store";
import {
  allPartsVisible,
  defaultBrush,
  type PaintSettings,
} from "./skin-paint";
import {
  createLibraryClient,
  withLibrary,
  type LibraryClient,
} from "./skin-library-client";
import {
  libraryError,
  prepareSkinContent,
  skinLibraryLayer,
  type SkinLibrary,
  type StoredSkin,
} from "./skin-library";
import { readTestBody, effectTest, toPromise } from "@/tests/effect-test";
import { blockedIndexedDb } from "@/test/fakes";

/** Open a library client that closes when the test ends. */
const tab = (factory: IDBFactory) =>
  Effect.acquireRelease(
    Effect.sync(() => createLibraryClient(skinLibraryLayer({ factory }))),
    (client) => client.dispose,
  );

/** Start an effect at once, as a caller that does not wait for it would. */
const begin = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.forkChild(effect, { startImmediately: true });

/** Run one library operation. */
const runOn = <A, E>(
  library: LibraryClient,
  effect: Effect.Effect<A, E, SkinLibrary>,
) => library.run(effect);

/** Timers that run only when a test moves time forward. */
function manualTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; callback: () => void }>();
  let ids = 0;
  const schedule: Timer = (callback, ms) => {
    const id = ++ids;
    pending.set(id, { at: now + ms, callback });
    return () => {
      pending.delete(id);
    };
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of pending)
      if (timer.at <= now) {
        pending.delete(id);
        timer.callback();
      }
  };
  return { schedule, advance, pending: () => pending.size };
}

/** An editor whose session is disposed when the test ends. */
function editor(
  library: LibraryClient | undefined,
  saveDelayMs = 0,
  locale?: Locale,
  locks?: SessionLocks,
  schedule?: Timer,
) {
  const store = new SkinEditorStore();
  store.load(createTemplate("classic"));
  return Effect.acquireRelease(
    Effect.sync(
      () =>
        new EditorSession(store, library, {
          saveDelayMs,
          locale: locale === undefined ? undefined : () => locale,
          locks,
          ...(schedule ? { schedule } : {}),
        }),
    ),
    (session) => session.dispose(),
  ).pipe(Effect.map((session) => ({ store, session })));
}

/** A client that counts its draft writes. */
function counting(real: LibraryClient) {
  const count = { writes: 0 };
  const client: LibraryClient = {
    ...real,
    run: (effect) => {
      count.writes++;
      return real.run(effect);
    },
  };
  return { client, count };
}

const paint = (store: SkinEditorStore, value: number) =>
  store.apply((_pixels, builder) => {
    builder.write(pixelOffset(9, 9) / 4, [value, 0, 0, 255]);
  });

const keptSkin = Effect.fn("keptSkin")(function* (
  library: LibraryClient,
  seed = 1,
) {
  const document = createTemplate("classic");
  document.pixels.set([seed, 0, 0, 255], pixelOffset(8, 8));
  const png = yield* exportSkinPng(document.pixels);
  const content = yield* prepareSkinContent(new Blob([png]));
  const { skin } = yield* runOn(
    library,
    withLibrary((l) =>
      l.add(
        { name: "Harbor", content, source: { kind: "file" } },
        { dedupe: false },
      ),
    ),
  );
  return skin;
});

const open = Effect.fn("open")(function* (
  session: EditorSession,
  skin: StoredSkin,
) {
  const document = yield* documentOf(skin.current.png, skin.current.variant);
  session.start(document, {
    skinId: skin.id,
    baseRevision: skin.revision,
    name: skin.name,
  });
});

/** Let settled promise callbacks, such as a lock release, run. */
const settle = () => Effect.sleep(1);

const pencil: PaintSettings = {
  ...defaultBrush,
  layer: "base",
  color: [10, 20, 30, 255],
  visibility: allPartsVisible(),
};

const list = (library: LibraryClient) =>
  runOn(
    library,
    withLibrary((l) => l.list),
  );

const bytes = (blob: Blob) =>
  readTestBody(() => blob.arrayBuffer()).pipe(
    Effect.map((buffer) => new Uint8Array(buffer)),
  );

effectTest("autosave writes only the editor's own draft, never the skin", () =>
  Effect.gen(function* () {
    const library = yield* tab(new IDBFactory());
    const skin = yield* keptSkin(library);
    const { store, session } = yield* editor(library);
    yield* open(session, skin);
    assert.equal(session.getSnapshot().dirty, false);
    paint(store, 200);
    assert.equal(session.getSnapshot().dirty, true);
    yield* session.flush();
    const listing = yield* list(library);
    assert.equal(listing.sessions.length, 1);
    assert.equal(listing.sessions[0]?.id, session.getSnapshot().sessionId);
    assert.equal(listing.sessions[0].baseRevision, skin.revision);
    assert.equal(listing.skins[0]?.revision, skin.revision);
    const storedBytes = yield* bytes(listing.skins[0].current.png);
    const skinBytes = yield* bytes(skin.current.png);
    assert.deepEqual(storedBytes, skinBytes);
  }),
);

effectTest(
  "autosave waits for a quiet moment and never writes during a stroke",
  () =>
    Effect.gen(function* () {
      const real = yield* tab(new IDBFactory());
      const { client, count } = counting(real);
      const timers = manualTimers();
      const { store, session } = yield* editor(
        client,
        30,
        undefined,
        undefined,
        timers.schedule,
      );
      paint(store, 10);
      timers.advance(29);
      assert.equal(count.writes, 0);
      // A stroke cancels the scheduled write until the stroke ends.
      store.beginStroke("pencil", pencil, 8, 8);
      store.strokeTo(12, 8);
      assert.equal(timers.pending(), 0);
      timers.advance(60);
      assert.equal(count.writes, 0);
      store.endStroke();
      timers.advance(29);
      assert.equal(count.writes, 0);
      timers.advance(1);
      // The scheduled write runs; a flush queued after it waits for it.
      yield* session.flush();
      assert.equal(count.writes, 2);
      const listing = yield* list(real);
      assert.equal(listing.sessions.length, 1);
      assert.equal(listing.sessions[0]?.id, session.getSnapshot().sessionId);
    }),
);

effectTest(
  "an explicit flush replaces the scheduled write and resolves after it",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const timers = manualTimers();
      const { store, session } = yield* editor(
        library,
        30,
        undefined,
        undefined,
        timers.schedule,
      );
      paint(store, 11);
      assert.equal(timers.pending(), 1);
      const flushed = yield* session.flush();
      assert.equal(flushed, true);
      const listing = yield* list(library);
      assert.equal(listing.sessions.length, 1);
      // The schedule is cancelled, so it cannot write a second time.
      assert.equal(timers.pending(), 0);
    }),
);

effectTest(
  "discard cancels a scheduled autosave so the draft does not come back",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const timers = manualTimers();
      const { store, session } = yield* editor(
        library,
        20,
        undefined,
        undefined,
        timers.schedule,
      );
      paint(store, 12);
      yield* session.flush();
      paint(store, 13);
      yield* session.discard();
      timers.advance(50);
      yield* session.flush();
      const listing = yield* list(library);
      assert.equal(listing.sessions.length, 0);
      assert.equal(session.getSnapshot().dirty, false);
    }),
);

effectTest("dispose writes pending work and resolves after the write", () =>
  Effect.gen(function* () {
    const library = yield* tab(new IDBFactory());
    const timers = manualTimers();
    const store = new SkinEditorStore();
    store.load(createTemplate("classic"));
    const session = new EditorSession(store, library, {
      saveDelayMs: 10_000,
      schedule: timers.schedule,
    });
    paint(store, 14);
    yield* session.dispose();
    const listing = yield* list(library);
    assert.equal(listing.sessions.length, 1);
    // The store no longer schedules writes for this session.
    paint(store, 15);
    assert.equal(timers.pending(), 0);
  }),
);

effectTest(
  "a queued draft keeps its pixels and owner when another skin opens",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const skin = yield* keptSkin(library);
      const { store, session } = yield* editor(library);
      yield* open(session, skin);
      paint(store, 201);
      store.setVariant("slim");
      const previous = store.document();
      const previousId = session.getSnapshot().sessionId;
      const saving = yield* begin(session.flush());
      session.start(createTemplate("classic"), { name: "Next skin" });
      yield* Fiber.join(saving);
      const listing = yield* list(library);
      assert.equal(listing.sessions.length, 1);
      const draft = yield* Effect.fromNullishOr(listing.sessions[0]);
      assert.equal(draft.id, previousId);
      assert.equal(draft.skinId, skin.id);
      assert.equal(draft.variant, "slim");
      const document2 = yield* documentOf(draft.png, draft.variant);
      assert.deepEqual(document2.pixels, previous.pixels);
      assert.equal(session.getSnapshot().dirty, false);
    }),
);

effectTest(
  "a queued autosave does not recreate a draft after saving the skin",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const skin = yield* keptSkin(library);
      const { store, session } = yield* editor(library);
      yield* open(session, skin);
      paint(store, 202);
      const saving = yield* begin(session.save());
      const autosaving = yield* begin(session.flush());
      const savingResult = yield* Fiber.join(saving);
      assert.equal(savingResult.kind, "saved");
      yield* Fiber.join(autosaving);
      const listing = yield* list(library);
      assert.equal(listing.sessions.length, 0);
    }),
);

effectTest(
  "save replaces the current version, keeps the original, and ends the draft",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const skin = yield* keptSkin(library);
      const { store, session } = yield* editor(library);
      yield* open(session, skin);
      paint(store, 200);
      store.setVariant("slim");
      yield* session.flush();
      const result = yield* session.save();
      assert.equal(result.kind, "saved");
      assert.equal(result.variant, "slim");
      assert.equal(result.skin?.id, skin.id);
      assert.equal(session.getSnapshot().dirty, false);
      const listing = yield* list(library);
      assert.equal(listing.sessions.length, 0);
      const saved = yield* Effect.fromNullishOr(listing.skins[0]);
      assert.equal(saved.current.variant, "slim");
      assert.equal(saved.original.hash, skin.original.hash);
      const fileBytes = yield* bytes(result.file);
      const savedBytes = yield* bytes(saved.current.png);
      assert.deepEqual(fileBytes, savedBytes);
      // Later saves start from the new revision.
      paint(store, 10);
      const saved2 = yield* session.save();
      assert.equal(saved2.kind, "saved");
    }),
);

effectTest(
  "save as copy selects a new skin and leaves the source unchanged",
  () =>
    Effect.gen(function* () {
      const library = yield* tab(new IDBFactory());
      const skin = yield* keptSkin(library);
      const { store, session } = yield* editor(library);
      yield* open(session, skin);
      paint(store, 99);
      yield* session.flush();
      const result = yield* session.saveCopy();
      assert.equal(result.kind, "saved");
      assert.notEqual(result.skin?.id, skin.id);
      assert.equal(result.name, "Harbor copy");
      assert.equal(result.skin?.source.copiedFrom, skin.id);
      const listing = yield* list(library);
      const source = yield* Effect.fromNullishOr(
        listing.skins.find((entry) => entry.id === skin.id),
      );
      assert.equal(source.revision, skin.revision);
      assert.equal(source.current.hash, skin.current.hash);
      assert.equal(listing.sessions.length, 0);
      // The editor now works on the copy.
      assert.equal(session.getSnapshot().target.skinId, result.skin.id);
    }),
);

effectTest(
  "an unsaved draft survives a reload and continues in a new session",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const first = yield* tab(factory);
      const skin = yield* keptSkin(first);
      const before = yield* editor(first);
      yield* open(before.session, skin);
      before.store.setVariant("slim");
      paint(before.store, 77);
      yield* before.session.flush();
      const pixels = before.store.pixels.slice();
      const oldId = before.session.getSnapshot().sessionId;

      // After a reload, a new editor finds the draft for this skin.
      const reloaded = yield* tab(factory);
      const after = yield* editor(reloaded);
      yield* open(after.session, skin);
      const recovery = yield* after.session.loadRecovery();
      assert.deepEqual(
        recovery.map((draft) => draft.id),
        [oldId],
      );
      const oldDraft = yield* Effect.fromNullishOr(recovery[0]);
      yield* after.session.continueDraft(oldDraft);
      assert.deepEqual(after.store.pixels, pixels);
      assert.equal(after.store.getSnapshot().variant, "slim");
      assert.equal(after.session.getSnapshot().dirty, true);
      const listing = yield* list(reloaded);
      assert.deepEqual(
        listing.sessions.map((session) => session.id),
        [after.session.getSnapshot().sessionId],
      );
      // Discard returns to the saved skin, not to the draft.
      yield* after.session.discard();
      assert.equal(after.store.getSnapshot().variant, "classic");
      const listing2 = yield* list(reloaded);
      assert.equal(listing2.sessions.length, 0);
    }),
);

effectTest(
  "two editors on one skin keep both drafts and the second save conflicts",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const tabA = yield* tab(factory);
      const tabB = yield* tab(factory);
      const skin = yield* keptSkin(tabA);
      const a = yield* editor(tabA);
      const b = yield* editor(tabB);
      yield* open(a.session, skin);
      yield* open(b.session, skin);
      paint(a.store, 1);
      b.store.setVariant("slim");
      const flushA = yield* begin(a.session.flush());
      const flushB = yield* begin(b.session.flush());
      yield* Fiber.joinAll([flushA, flushB]);
      const listing2 = yield* list(tabA);
      assert.equal(listing2.sessions.length, 2);

      // B changes only the model, then A tries to save pixels.
      const saved = yield* b.session.save();
      assert.equal(saved.kind, "saved");
      const conflict = yield* a.session.save();
      assert.equal(conflict.kind, "changed");
      assert.equal(conflict.skin.current.variant, "slim");
      // A's draft is still there; nothing was lost.
      const listing3 = yield* list(tabA);
      assert.equal(listing3.sessions.length, 1);
      const copy = yield* a.session.saveCopy();
      assert.equal(copy.kind, "saved");
      const listing = yield* list(tabA);
      assert.equal(listing.skins.length, 2);
      assert.equal(listing.sessions.length, 0);
    }),
);

effectTest("a skin removed while editing can still be saved as a copy", () =>
  Effect.gen(function* () {
    const factory = new IDBFactory();
    const tabA = yield* tab(factory);
    const tabB = yield* tab(factory);
    const skin = yield* keptSkin(tabA);
    const { store, session } = yield* editor(tabA);
    yield* open(session, skin);
    paint(store, 5);
    yield* session.flush();
    yield* runOn(
      tabB,
      withLibrary((l) => l.remove(skin.id)),
    );
    const saved = yield* session.save();
    assert.equal(saved.kind, "removed");
    const copy = yield* session.saveCopy();
    assert.equal(copy.kind, "saved");
    const listing = yield* list(tabA);
    assert.equal(listing.skins.length, 1);
  }),
);

effectTest("save as copy names the copy in the visitor's language", () =>
  Effect.gen(function* () {
    const library = yield* tab(new IDBFactory());
    const skin = yield* keptSkin(library);
    const { store, session } = yield* editor(library, 0, "ru");
    yield* open(session, skin);
    paint(store, 4);
    const result = yield* session.saveCopy();
    assert.equal(result.kind, "saved");
    assert.equal(result.name, "Harbor (копия)");
    assert.equal(result.file.name, "Harbor (копия).png");
  }),
);

effectTest(
  "a draft written after another tab removed its skin can become a new skin",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const tabA = yield* tab(factory);
      const tabB = yield* tab(factory);
      const skin = yield* keptSkin(tabA);
      // Tab B removes the skin, then tab A's next autosave writes a draft for it.
      const a = yield* editor(tabA);
      yield* open(a.session, skin);
      yield* runOn(
        tabB,
        withLibrary((l) => l.remove(skin.id)),
      );
      paint(a.store, 6);
      yield* a.session.flush();

      const reloadedLibrary = yield* tab(factory);
      const reloaded = yield* editor(reloadedLibrary);
      const recovery = yield* reloaded.session.loadRecovery();
      assert.equal(recovery.length, 1);
      assert.deepEqual(reloaded.session.getSnapshot().orphans, [
        recovery[0]?.id,
      ]);
      const orphan = yield* Effect.fromNullishOr(recovery[0]);
      const saved = yield* reloaded.session.saveDraftAsSkin(orphan);
      assert.equal(saved?.name, "Harbor");
      assert.notEqual(saved.id, skin.id);
      assert.deepEqual(reloaded.session.getSnapshot().recovery, []);
      assert.deepEqual(reloaded.session.getSnapshot().orphans, []);
      const listing = yield* list(tabA);
      assert.deepEqual(
        listing.skins.map((entry) => entry.id),
        [saved.id],
      );
      // The draft became the skin, so it is no longer offered for recovery.
      assert.equal(listing.sessions.length, 0);
    }),
);

effectTest(
  "continuing a draft whose skin was removed saves it as a new skin",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const tabA = yield* tab(factory);
      const skin = yield* keptSkin(tabA);
      const a = yield* editor(tabA);
      yield* open(a.session, skin);
      yield* runOn(
        tabA,
        withLibrary((l) => l.remove(skin.id)),
      );
      paint(a.store, 8);
      yield* a.session.flush();

      const library = yield* tab(factory);
      const b = yield* editor(library);
      const [draft] = yield* b.session.loadRecovery();
      const recovered = yield* Effect.fromNullishOr(draft);
      yield* b.session.continueDraft(recovered);
      assert.equal(b.session.getSnapshot().target.skinId, undefined);
      assert.equal(b.session.getSnapshot().target.name, "Harbor");
      // The continued draft no longer points at the removed skin.
      const continued = (yield* list(library)).sessions.find(
        (entry) => entry.id === b.session.getSnapshot().sessionId,
      );
      assert.equal(continued?.skinId, undefined);
      const result = yield* b.session.save();
      assert.equal(result.kind, "saved");
      assert.notEqual(result.skin?.id, skin.id);
      assert.equal(result.skin?.name, "Harbor");
    }),
);

effectTest(
  "without a library, saving returns the edited PNG for the form only",
  () =>
    Effect.gen(function* () {
      const { store, session } = yield* editor(undefined);
      session.start(createTemplate("classic"), { name: "harbor" });
      paint(store, 3);
      assert.equal(session.getSnapshot().drafts.kind, "off");
      const result = yield* session.save();
      assert.equal(result.kind, "saved");
      assert.equal(result.skin, undefined);
      assert.equal(result.file.name, "harbor.png");
      const reopened = yield* documentOf(result.file, result.variant);
      assert.deepEqual(reopened.pixels, store.pixels);
    }),
);

effectTest("new work is saved as a new skin on the first save", () =>
  Effect.gen(function* () {
    const library = yield* tab(new IDBFactory());
    const { store, session } = yield* editor(library);
    session.start(createTemplate("slim"), { name: "New skin" });
    paint(store, 8);
    const result = yield* session.save();
    assert.equal(result.kind, "saved");
    const listing = yield* list(library);
    assert.equal(listing.skins.length, 1);
    assert.equal(listing.skins[0]?.source.kind, "editor");
    assert.equal(session.getSnapshot().target.skinId, listing.skins[0].id);
  }),
);

effectTest(
  "when the library cannot open, saving returns the PNG without asking",
  () =>
    Effect.gen(function* () {
      const blocked = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createLibraryClient(
            skinLibraryLayer({
              factory: blockedIndexedDb,
            }),
          ),
        ),
        (client) => client.dispose,
      );
      const { store, session } = yield* editor(blocked);
      session.start(createTemplate("classic"), { name: "harbor" });
      yield* session.loadRecovery();
      assert.equal(session.getSnapshot().drafts.kind, "off");
      paint(store, 4);
      const result = yield* session.save();
      assert.equal(result.kind, "saved");
      assert.equal(result.skin, undefined);
    }),
);

effectTest(
  "drafts come back after a full storage write, and stop when the library cannot open",
  () =>
    Effect.gen(function* () {
      const real = yield* tab(new IDBFactory());
      let failWith: "full" | "unavailable" | undefined = "full";
      const flaky: LibraryClient = {
        ...real,
        run: (effect) =>
          failWith ? Effect.fail(libraryError(failWith)) : real.run(effect),
      };
      const { store, session } = yield* editor(flaky);
      paint(store, 1);
      // The caller learns that the work is not kept, for example to stay open.
      const flushed = yield* session.flush();
      assert.equal(flushed, false);
      assert.equal(session.getSnapshot().drafts.kind, "off");
      // The user frees space; the next change writes the draft again.
      failWith = undefined;
      paint(store, 2);
      const flushed2 = yield* session.flush();
      assert.equal(flushed2, true);
      assert.equal(session.getSnapshot().drafts.kind, "saved");
      const listing = yield* list(real);
      assert.equal(listing.sessions.length, 1);

      failWith = "unavailable";
      paint(store, 3);
      yield* session.flush();
      assert.equal(session.getSnapshot().drafts.kind, "off");
      failWith = undefined;
      paint(store, 4);
      yield* session.flush();
      assert.equal(session.getSnapshot().drafts.kind, "off");
    }),
);

/** Web Locks shared by the tabs of one browser. */
function browserLocks(): SessionLocks {
  const held = new Set<string>();
  return {
    request: (name, callback) => {
      held.add(name);
      return toPromise(
        Effect.promise(callback).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.delete(name);
            }),
          ),
        ),
      );
    },
    query: () =>
      Promise.resolve({
        held: [...held].map((name) => ({ name, mode: "exclusive" as const })),
        pending: [],
      }),
  };
}

/** A client that can fail its next calls with a storage error. */
function failing(real: LibraryClient) {
  const control = { fail: false, runs: 0 };
  const client: LibraryClient = {
    ...real,
    run: (effect) => {
      control.runs++;
      return control.fail
        ? Effect.fail(libraryError("full"))
        : real.run(effect);
    },
  };
  return { client, control };
}

effectTest(
  "a page-hide flush starts its write at once and wins over an older queued write",
  () =>
    Effect.gen(function* () {
      const real = yield* tab(new IDBFactory());
      // The library is open, so a write starts without waiting.
      yield* list(real);
      const { client, control } = failing(real);
      const { store, session } = yield* editor(client, 10_000);
      paint(store, 1);
      assert.equal(session.getSnapshot().drafts.kind, "idle");
      const queued = yield* begin(session.flush());
      paint(store, 2);
      const runs = control.runs;
      const hidden = yield* begin(session.flushNow());
      assert.equal(control.runs, runs + 1);
      yield* Fiber.joinAll([queued, hidden]);
      assert.equal(session.getSnapshot().drafts.kind, "saved");
      const [draft] = (yield* list(real)).sessions;
      const { png, variant } = yield* Effect.fromNullishOr(draft);
      const kept = yield* documentOf(png, variant);
      assert.deepEqual(kept.pixels, store.pixels);
      // New work has no draft yet.
      session.start(createTemplate("slim"), { name: "Other" });
      assert.equal(session.getSnapshot().drafts.kind, "idle");
    }),
);

effectTest(
  "recovery leaves out drafts that an open editor in another tab owns",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const locks = browserLocks();
      const aLibrary = yield* tab(factory);
      const a = yield* editor(aLibrary, 0, undefined, locks);
      paint(a.store, 3);
      yield* a.session.flush();
      const draftId = a.session.getSnapshot().sessionId;

      const bLibrary = yield* tab(factory);
      const b = yield* editor(bLibrary, 0, undefined, locks);
      const recovery = yield* b.session.loadRecovery();
      assert.deepEqual(recovery, []);
      // Tab A closes; its draft can now be continued.
      yield* a.session.dispose();
      yield* settle();
      const recovery2 = yield* b.session.loadRecovery();
      assert.deepEqual(
        recovery2.map((draft) => draft.id),
        [draftId],
      );
    }),
);

effectTest(
  "a failed skin read leaves the draft in place instead of losing its base",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const tabA = yield* tab(factory);
      const skin = yield* keptSkin(tabA);
      const a = yield* editor(tabA);
      yield* open(a.session, skin);
      paint(a.store, 6);
      yield* a.session.flush();
      yield* a.session.dispose();

      const real = yield* tab(factory);
      /** Only the next call fails, as a busy disk would fail one read. */
      let failNext = false;
      const library: LibraryClient = {
        ...real,
        run: (effect) => {
          if (!failNext) return real.run(effect);
          failNext = false;
          return Effect.fail(libraryError("failed"));
        },
      };
      const b = yield* editor(library);
      const [draft] = yield* b.session.loadRecovery();
      const recovered = yield* Effect.fromNullishOr(draft);
      failNext = true;
      const failed = yield* Effect.flip(b.session.continueDraft(recovered));
      assert.equal("reason" in failed && failed.reason, "failed");
      // Nothing moved: the draft is still offered under its own id.
      const listing = yield* list(real);
      assert.deepEqual(
        listing.sessions.map((entry) => entry.id),
        [recovered.id],
      );
      assert.equal(b.session.getSnapshot().dirty, false);
      // Trying again opens the draft against its skin, so Discard returns to it.
      const outcome = yield* b.session.continueDraft(recovered);
      assert.equal(outcome, "continued");
      assert.equal(b.session.getSnapshot().target.skinId, skin.id);
      yield* b.session.discard();
      const original = yield* documentOf(
        skin.current.png,
        skin.current.variant,
      );
      assert.deepEqual(b.store.pixels, original.pixels);
    }),
);

effectTest("continuing a draft that is gone drops it from the list", () =>
  Effect.gen(function* () {
    const factory = new IDBFactory();
    const aLibrary = yield* tab(factory);
    const a = yield* editor(aLibrary);
    paint(a.store, 4);
    yield* a.session.flush();
    yield* a.session.dispose();

    const bLibrary = yield* tab(factory);
    const b = yield* editor(bLibrary);
    const cLibrary = yield* tab(factory);
    const c = yield* editor(cLibrary);
    const [draft] = yield* b.session.loadRecovery();
    yield* c.session.loadRecovery();
    const recovered = yield* Effect.fromNullishOr(draft);
    // A double click continues the draft once. The second click finds the
    // editor already working on the continued draft and leaves it alone.
    const continueDraftB = yield* begin(b.session.continueDraft(recovered));
    const continueDraftB2 = yield* begin(b.session.continueDraft(recovered));
    const results = yield* Fiber.joinAll([continueDraftB, continueDraftB2]);
    assert.deepEqual(Arr.sort(results, Order.String), [
      "continued",
      "superseded",
    ]);
    const listing = yield* list(bLibrary);
    assert.deepEqual(
      listing.sessions.map((entry) => entry.id),
      [b.session.getSnapshot().sessionId],
    );
    // Another tab still lists the draft, but it is gone.
    const outcome = yield* c.session.continueDraft(recovered);
    assert.equal(outcome, "missing");
    assert.deepEqual(c.session.getSnapshot().recovery, []);
  }),
);

effectTest(
  "a discarded draft leaves the list only after the delete, and undo brings it back",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const aLibrary = yield* tab(factory);
      const a = yield* editor(aLibrary);
      paint(a.store, 5);
      yield* a.session.flush();
      yield* a.session.dispose();

      const real = yield* tab(factory);
      const { client, control } = failing(real);
      const b = yield* editor(client);
      const [draft] = yield* b.session.loadRecovery();
      const recovered = yield* Effect.fromNullishOr(draft);
      control.fail = true;
      yield* Effect.flip(b.session.discardDraft(recovered));
      assert.deepEqual(
        b.session.getSnapshot().recovery.map((entry) => entry.id),
        [recovered.id],
      );
      control.fail = false;
      yield* b.session.discardDraft(recovered);
      assert.deepEqual(b.session.getSnapshot().recovery, []);
      const listing = yield* list(real);
      assert.equal(listing.sessions.length, 0);
      yield* b.session.restoreDraft(recovered);
      assert.deepEqual(
        b.session.getSnapshot().recovery.map((entry) => entry.id),
        [recovered.id],
      );
    }),
);

/** A client whose calls wait while the gate is closed. */
function gated(real: LibraryClient, gate: Latch.Latch) {
  const client: LibraryClient = {
    ...real,
    run: (effect) => gate.await.pipe(Effect.andThen(real.run(effect))),
  };
  return {
    client,
    close: gate.close,
    open: gate.open,
  };
}

const ids = (drafts: readonly { readonly id: string }[]) =>
  drafts.map((draft) => draft.id);

effectTest(
  "interrupting a close waiter keeps the lock until the write finishes",
  () =>
    Effect.gen(function* () {
      const released = yield* Latch.make();
      const locks: SessionLocks = {
        request: (_name, hold) =>
          toPromise(
            Effect.promise(hold).pipe(
              Effect.andThen(released.open),
              Effect.asVoid,
            ),
          ),
        query: () => Promise.resolve({}),
      };
      const library = yield* tab(new IDBFactory());
      const latch = yield* Latch.make(true);
      const gate = gated(library, latch);
      const { store, session } = yield* editor(
        gate.client,
        0,
        undefined,
        locks,
      );
      paint(store, 7);
      yield* gate.close;
      const closing = yield* begin(session.dispose());
      yield* Fiber.interrupt(closing);
      assert.equal(released.isOpen(), false);
      yield* gate.open;
      yield* released.await;
    }),
);

effectTest(
  "a lock granted after disposal releases without a second close",
  () =>
    Effect.gen(function* () {
      const grant = yield* Latch.make();
      const released = yield* Latch.make();
      const locks: SessionLocks = {
        request: (_name, hold) =>
          toPromise(
            grant.await.pipe(
              Effect.andThen(Effect.promise(hold)),
              Effect.andThen(released.open),
              Effect.asVoid,
            ),
          ),
        query: () => Promise.resolve({}),
      };
      const library = yield* tab(new IDBFactory());
      const { session } = yield* editor(library, 0, undefined, locks);
      yield* session.dispose();
      yield* grant.open;
      yield* released.await;
    }),
);

effectTest(
  "a closing editor keeps its lock until its last draft write ends",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const locks = browserLocks();
      const gateLibrary = yield* tab(factory);
      const latch = yield* Latch.make(true);
      const gate = gated(gateLibrary, latch);
      const a = yield* editor(gate.client, 0, undefined, locks);
      paint(a.store, 7);
      yield* a.session.flush();
      const id = a.session.getSnapshot().sessionId;
      paint(a.store, 8);
      yield* gate.close;
      const disposing = yield* begin(a.session.dispose());
      yield* settle();
      // The older draft exists, but a newer write of it is still pending.
      const bLibrary = yield* tab(factory);
      const b = yield* editor(bLibrary, 0, undefined, locks);
      const recovery = yield* b.session.loadRecovery();
      assert.deepEqual(recovery, []);
      yield* gate.open;
      yield* Fiber.join(disposing);
      yield* settle();
      const recovery2 = yield* b.session.loadRecovery();
      assert.deepEqual(ids(recovery2), [id]);
    }),
);

effectTest(
  "other work keeps the old session's lock until its queued write ends",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const locks = browserLocks();
      const gateLibrary = yield* tab(factory);
      const latch = yield* Latch.make(true);
      const gate = gated(gateLibrary, latch);
      const a = yield* editor(gate.client, 0, undefined, locks);
      paint(a.store, 9);
      yield* a.session.flush();
      const id = a.session.getSnapshot().sessionId;
      paint(a.store, 10);
      yield* gate.close;
      const writing = yield* begin(a.session.flush());
      a.session.start(createTemplate("slim"), { name: "Next skin" });
      yield* settle();
      const bLibrary = yield* tab(factory);
      const b = yield* editor(bLibrary, 0, undefined, locks);
      const recovery = yield* b.session.loadRecovery();
      assert.deepEqual(recovery, []);
      yield* gate.open;
      const writingResult = yield* Fiber.join(writing);
      assert.equal(writingResult, true);
      yield* settle();
      const recovery2 = yield* b.session.loadRecovery();
      assert.deepEqual(ids(recovery2), [id]);
    }),
);

effectTest(
  "a discarded session keeps its lock until its draft is deleted",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const locks = browserLocks();
      const gateLibrary = yield* tab(factory);
      const latch = yield* Latch.make(true);
      const gate = gated(gateLibrary, latch);
      const a = yield* editor(gate.client, 0, undefined, locks);
      paint(a.store, 11);
      yield* a.session.flush();
      yield* gate.close;
      const discarding = yield* begin(a.session.discard());
      yield* settle();
      // Another tab must not continue a draft that is about to be deleted.
      const bLibrary = yield* tab(factory);
      const b = yield* editor(bLibrary, 0, undefined, locks);
      const recovery = yield* b.session.loadRecovery();
      assert.deepEqual(recovery, []);
      yield* gate.open;
      yield* Fiber.join(discarding);
      yield* settle();
      const recovery2 = yield* b.session.loadRecovery();
      assert.deepEqual(recovery2, []);
      const listingLibrary = yield* tab(factory);
      const listing = yield* list(listingLibrary);
      assert.equal(listing.sessions.length, 0);
    }),
);

effectTest("a failed recovery read is shown and does not stop drafts", () =>
  Effect.gen(function* () {
    const real = yield* tab(new IDBFactory());
    const { client, control } = failing(real);
    const { store, session } = yield* editor(client);
    control.fail = true;
    const recovery = yield* session.loadRecovery();
    assert.deepEqual(recovery, []);
    assert.ok(session.getSnapshot().recoveryError);
    assert.equal(session.getSnapshot().drafts.kind, "idle");
    control.fail = false;
    paint(store, 12);
    const flushed = yield* session.flush();
    assert.equal(flushed, true);
    assert.equal(session.getSnapshot().drafts.kind, "saved");
    yield* session.loadRecovery();
    assert.equal(session.getSnapshot().recoveryError, undefined);
  }),
);

effectTest(
  "a newer recovery read cancels the older one and keeps its own result",
  () =>
    Effect.gen(function* () {
      const real = yield* tab(new IDBFactory());
      let interrupted = false;
      let hold = true;
      const client: LibraryClient = {
        ...real,
        // The first read waits until it is cancelled.
        run: (effect) => {
          if (!hold) return real.run(effect);
          hold = false;
          return Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          );
        },
      };
      const { session } = yield* editor(client);
      const older = yield* begin(session.loadRecovery());
      const newer = yield* begin(session.loadRecovery());
      const newerResult = yield* Fiber.join(newer);
      assert.deepEqual(newerResult, []);
      const olderResult = yield* Fiber.join(older);
      assert.deepEqual(olderResult, []);
      assert.equal(interrupted, true);
      assert.equal(session.getSnapshot().recoveryError, undefined);
    }),
);

effectTest(
  "continuing a draft leaves new work alone when the editor moved on",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const aLibrary = yield* tab(factory);
      const a = yield* editor(aLibrary);
      paint(a.store, 13);
      yield* a.session.flush();
      yield* a.session.dispose();

      const library = yield* tab(factory);
      // No autosave of the new work, so the listing shows only the old draft.
      const b = yield* editor(library, 10_000);
      const [draft] = yield* b.session.loadRecovery();
      const recovered = yield* Effect.fromNullishOr(draft);
      const continuing = yield* begin(b.session.continueDraft(recovered));
      // The user chooses Create skin while the draft is read.
      b.session.start(createTemplate("slim"), { name: "Fresh" });
      paint(b.store, 14);
      const continuingResult = yield* Fiber.join(continuing);
      assert.equal(continuingResult, "superseded");
      assert.equal(b.session.getSnapshot().target.name, "Fresh");
      assert.equal(b.store.getSnapshot().variant, "slim");
      assert.equal(b.session.getSnapshot().dirty, true);
      // The draft is untouched and still offered.
      const listing = yield* list(library);
      assert.deepEqual(ids(listing.sessions), [recovered.id]);
    }),
);

effectTest("a draft kept on close is offered once its lock is free", () =>
  Effect.gen(function* () {
    const locks = browserLocks();
    const client = yield* tab(new IDBFactory());
    const { store, session } = yield* editor(client, 0, undefined, locks);
    const recovery = yield* session.loadRecovery();
    assert.deepEqual(recovery, []);
    paint(store, 15);
    const flushed = yield* session.flush();
    assert.equal(flushed, true);
    const kept = session.getSnapshot().sessionId;
    // Closing the editor starts a new session; the old draft stays.
    session.start(createTemplate("classic"), { name: "New skin" });
    // No one asks again: the session reads the list once the lock is free.
    yield* Effect.callback<undefined>((resume) => {
      const stop = session.subscribe(() => {
        if (session.getSnapshot().recovery.length === 0) return;
        stop();
        resume(Effect.undefined);
      });
      return Effect.sync(stop);
    });
    assert.deepEqual(ids(session.getSnapshot().recovery), [kept]);
  }),
);

effectTest(
  "other tabs never offer a draft while it moves to the editor that continues it",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const locks = browserLocks();
      const aLibrary = yield* tab(factory);
      const a = yield* editor(aLibrary, 0, undefined, locks);
      paint(a.store, 16);
      yield* a.session.flush();
      yield* a.session.dispose();
      yield* settle();

      const cLibrary = yield* tab(factory);
      const c = yield* editor(cLibrary, 0, undefined, locks);
      const real = yield* tab(factory);
      const seen: string[][] = [];
      // Tab C reads the list right after the move commits, before tab B
      // opens the moved draft.
      const client: LibraryClient = {
        ...real,
        run: (effect) =>
          real.run(effect).pipe(
            Effect.tap(() =>
              c.session.loadRecovery().pipe(
                Effect.flatMap((recovery) =>
                  Effect.sync(() => {
                    seen.push(ids(recovery));
                  }),
                ),
              ),
            ),
          ),
      };
      const b = yield* editor(client, 0, undefined, locks);
      const [draft] = (yield* list(real)).sessions;
      const listed = yield* Effect.fromNullishOr(draft);
      const outcome = yield* b.session.continueDraft(listed);
      assert.equal(outcome, "continued");
      assert.deepEqual(seen.at(-1), []);
    }),
);

effectTest(
  "saving a draft as a skin creates nothing when the draft is gone",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const aLibrary = yield* tab(factory);
      const a = yield* editor(aLibrary);
      paint(a.store, 17);
      yield* a.session.flush();
      yield* a.session.dispose();

      const library = yield* tab(factory);
      const b = yield* editor(library);
      const cLibrary = yield* tab(factory);
      const c = yield* editor(cLibrary);
      const [draft] = yield* b.session.loadRecovery();
      const recovered = yield* Effect.fromNullishOr(draft);
      yield* c.session.loadRecovery();
      // Tab B continues the draft; tab C still lists it.
      const outcome = yield* b.session.continueDraft(recovered);
      assert.equal(outcome, "continued");
      const created = yield* c.session.saveDraftAsSkin(recovered);
      assert.equal(created, undefined);
      assert.deepEqual(c.session.getSnapshot().recovery, []);
      const listing = yield* list(library);
      assert.equal(listing.skins.length, 0);
    }),
);

effectTest("a draft queued during a save belongs to the saved skin", () =>
  Effect.gen(function* () {
    const library = yield* tab(new IDBFactory());
    const { store, session } = yield* editor(library, 10_000);
    paint(store, 18);
    const saving = yield* begin(session.save());
    // The user paints on while the new skin is saved.
    paint(store, 19);
    const writing = yield* begin(session.flush());
    const result = yield* Fiber.join(saving);
    const writingResult = yield* Fiber.join(writing);
    assert.equal(writingResult, true);
    assert.equal(result.kind, "saved");
    const skin = yield* Effect.fromNullishOr(result.skin);
    const [draft] = (yield* list(library)).sessions;
    const { skinId, baseRevision } = yield* Effect.fromNullishOr(draft);
    assert.equal(skinId, skin.id);
    assert.equal(baseRevision, skin.revision);
  }),
);
