import { Array as Arr, Effect, Latch, Order } from "effect";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import type { SkinVariant } from "./skin";
import { createTemplate, exportSkinPng, pixelOffset } from "./skin-document";
import {
  createLibraryClient,
  withLibrary,
  type LibraryClient,
} from "./skin-library-client";
import { libraryError, skinLibraryLayer } from "./skin-library";
import {
  sameGenerationInput,
  SkinSelectionStore,
  type PreviewEvents,
} from "./skin-selection";
import { readTestBody, effectTest } from "@/tests/effect-test";

/** Open a library that closes when the test ends. */
const library = (factory = new IDBFactory()) =>
  Effect.acquireRelease(
    Effect.sync(() => createLibraryClient(skinLibraryLayer({ factory }))),
    (client) => client.dispose,
  );

/** A library whose calls never finish or always fail. */
const stalled: LibraryClient = {
  run: () => Effect.never,
  subscribe: () => () => {},
  dispose: Effect.void,
};
const failing: LibraryClient = {
  run: () =>
    Effect.fail(libraryError("full", undefined, "Browser storage is full.")),
  subscribe: () => () => {},
  dispose: Effect.void,
};

function skinFile(seed: number, name = `skin-${seed}.png`) {
  const document = createTemplate("classic");
  document.pixels.set([seed, 2, 3, 255], pixelOffset(8, 8));
  return exportSkinPng(document.pixels).pipe(
    Effect.map(
      (png) =>
        new File([png], name, {
          type: "image/png",
        }),
    ),
  );
}

/** Detection the test finishes by hand, in any order. */
function manualPreview() {
  const pending: {
    file: File;
    events: PreviewEvents;
    signal: AbortSignal;
  }[] = [];
  const waiting = new Set<() => void>();
  return {
    pending,
    preview: (file: File, events: PreviewEvents) =>
      Effect.callback<never>((_resume, signal) => {
        pending.push({ file, events, signal });
        for (const wake of waiting) wake();
        waiting.clear();
      }),
    next: (count = 1) =>
      Effect.gen(function* () {
        while (pending.length < count) {
          yield* Effect.callback<undefined>((resume) => {
            const wake = () => {
              resume(Effect.undefined);
            };
            if (pending.length >= count) wake();
            else waiting.add(wake);
            return Effect.sync(() => {
              waiting.delete(wake);
            });
          });
        }
      }),
  };
}

function autoPreview(variant: SkinVariant = "classic") {
  return (file: File, events: PreviewEvents) =>
    Effect.callback<never>(() => {
      events.preview(`blob:${file.name}`);
      events.detected(variant);
    });
}

const until = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !check(); i++) yield* Effect.sleep(1);
    assert.ok(check(), "condition not reached");
  });

const bytes = (blob: Blob) =>
  readTestBody(() => blob.arrayBuffer()).pipe(
    Effect.map((buffer) => new Uint8Array(buffer)),
  );

effectTest("a dropped skin is selected without waiting for the library", () =>
  Effect.gen(function* () {
    const store = new SkinSelectionStore({
      preview: autoPreview("slim"),
      library: stalled,
    });
    const file = yield* skinFile(1);
    store.selectFiles([file]);
    // Selected at once, before any library work.
    assert.equal(store.getSnapshot().selection?.status, "checking");
    yield* until(() => store.getSnapshot().selection?.status === "ready");
    const { selection, variant } = store.getSnapshot();
    assert.equal(variant, "slim");
    assert.equal(selection?.keep.kind, "saving");
    // The form sends an in-memory copy with the exact dropped bytes.
    assert.notEqual(selection.file, file);
    const fileBytes = yield* bytes(selection.file);
    const fileBytes2 = yield* bytes(file);
    assert.deepEqual(fileBytes, fileBytes2);
    store.dispose();
  }),
);

effectTest(
  "a failing library leaves the selection usable and says it was not kept",
  () =>
    Effect.gen(function* () {
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        library: failing,
      });
      const file = yield* skinFile(1);
      store.selectFiles([file]);
      yield* until(() => store.getSnapshot().selection?.keep.kind === "off");
      const selection = yield* Effect.fromNullishOr(
        store.getSnapshot().selection,
      );
      assert.equal(selection.status, "ready");
      assert.equal(selection.skinId, undefined);
      assert.equal(
        selection.keep.kind === "off" && selection.keep.message,
        "Browser storage is full.",
      );
      store.dispose();
    }),
);

effectTest("a late detection result never replaces a newer file", () =>
  Effect.gen(function* () {
    const preview = manualPreview();
    const store = new SkinSelectionStore({ preview: preview.preview });
    const file = yield* skinFile(1, "old.png");
    store.selectFiles([file]);
    yield* preview.next(1);
    const file2 = yield* skinFile(2, "new.png");
    store.selectFiles([file2]);
    yield* preview.next(2);
    const [old, next] = preview.pending;
    assert.ok(old && next);
    next.events.detected("slim");
    old.events.preview("blob:old");
    old.events.detected("classic");
    const { selection, variant, previewUrl } = store.getSnapshot();
    assert.equal(selection?.name, "new");
    assert.equal(variant, "slim");
    assert.equal(previewUrl, null);
    assert.equal(old.signal.aborted, true);
    store.dispose();
  }),
);

effectTest(
  "a newer file interrupts the older detection, so its failure is never reported",
  () =>
    Effect.gen(function* () {
      const failures: number[] = [];
      const preview = manualPreview();
      const store = new SkinSelectionStore({
        preview: preview.preview,
        events: {
          failed: (token) => {
            failures.push(token);
          },
        },
      });
      const file = yield* skinFile(1, "old.png");
      store.selectFiles([file]);
      yield* preview.next(1);
      const file2 = yield* skinFile(2, "new.png");
      store.selectFiles([file2]);
      yield* preview.next(2);
      const [old] = preview.pending;
      assert.equal(old?.signal.aborted, true);
      // Let the aborted request reject.
      yield* Effect.sleep(5);
      assert.deepEqual(failures, []);
      assert.equal(store.getSnapshot().selection?.status, "checking");
      store.dispose();
      assert.equal(preview.pending[1]?.signal.aborted, true);
    }),
);

effectTest("detection does not overwrite a model the user already picked", () =>
  Effect.gen(function* () {
    const preview = manualPreview();
    const store = new SkinSelectionStore({ preview: preview.preview });
    const file = yield* skinFile(1);
    store.selectFiles([file]);
    yield* preview.next();
    store.setVariant("slim");
    preview.pending[0]?.events.detected("classic");
    assert.equal(store.getSnapshot().variant, "slim");
    store.dispose();
  }),
);

effectTest("an editor model wins over detection", () =>
  Effect.gen(function* () {
    const store = new SkinSelectionStore({ preview: autoPreview("classic") });
    const file = yield* skinFile(1);
    store.select(file, { origin: "editor", variant: "slim" });
    yield* until(() => store.getSnapshot().selection?.status === "ready");
    assert.equal(store.getSnapshot().variant, "slim");
    assert.equal(store.getSnapshot().selection?.origin, "editor");
    store.dispose();
  }),
);

effectTest(
  "gallery selection preserves its model and pixels without writing to the library",
  () =>
    Effect.gen(function* () {
      let writes = 0;
      const store = new SkinSelectionStore({
        preview: autoPreview("classic"),
        library: {
          ...failing,
          run: () => {
            writes++;
            return Effect.fail(
              libraryError("failed", undefined, "Unexpected library write"),
            );
          },
        },
      });
      const file = yield* skinFile(7);
      store.select(file, {
        origin: "gallery",
        galleryId: "forest-ranger",
        name: "Forest ranger",
        variant: "slim",
      });
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      const state = store.getSnapshot();
      assert.equal(state.variant, "slim");
      assert.equal(state.selection?.galleryId, "forest-ranger");
      assert.equal(state.selection.skinId, undefined);
      assert.equal(state.selection.keep.kind, "catalog");
      const fileBytes = yield* bytes(state.selection.file);
      const fileBytes2 = yield* bytes(file);
      assert.deepEqual(fileBytes, fileBytes2);
      store.setVariant("classic");
      store.refresh();
      assert.equal(writes, 0);
      store.dispose();
    }),
);

effectTest(
  "a late library write links only the selection that started it",
  () =>
    Effect.gen(function* () {
      const client = yield* library();
      const gate = yield* Latch.make();
      const slow: LibraryClient = {
        ...client,
        run: (effect) => gate.await.pipe(Effect.andThen(client.run(effect))),
      };
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        library: slow,
      });
      const file = yield* skinFile(1, "first.png");
      store.selectFiles([file]);
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      const file2 = yield* skinFile(2, "second.png");
      store.selectFiles([file2]);
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      yield* gate.open;
      yield* until(() => store.getSnapshot().selection?.keep.kind === "kept");
      // The first write can still be running once the second selection is kept.
      let listing = yield* client.run(withLibrary((l) => l.list));
      for (let i = 0; i < 200 && listing.skins.length < 2; i++) {
        yield* Effect.sleep(1);
        listing = yield* client.run(withLibrary((l) => l.list));
      }
      const second = yield* Effect.fromNullishOr(
        listing.skins.find((skin) => skin.name === "second"),
      );
      assert.equal(listing.skins.length, 2);
      assert.equal(store.getSnapshot().selection?.skinId, second.id);
      store.dispose();
    }),
);

effectTest("a model picked while the skin is kept is saved to the skin", () =>
  Effect.gen(function* () {
    const client = yield* library();
    const store = new SkinSelectionStore({
      preview: autoPreview(),
      library: client,
    });
    const file = yield* skinFile(1);
    store.selectFiles([file]);
    yield* until(() => store.getSnapshot().selection?.status === "ready");
    store.setVariant("slim");
    yield* until(() => store.getSnapshot().selection?.keep.kind === "kept");
    yield* until(() => (store.getSnapshot().selection?.revision ?? 0) > 1);
    const skinId = yield* Effect.fromNullishOr(
      store.getSnapshot().selection?.skinId,
    );
    const skin = yield* client.run(withLibrary((l) => l.get(skinId)));
    assert.equal(skin.current.variant, "slim");
    assert.equal(skin.original.variant, "classic");
    store.dispose();
  }),
);

effectTest(
  "multi-file drops keep every valid skin but select only the first",
  () =>
    Effect.gen(function* () {
      const client = yield* library();
      const imported: [number, number][] = [];
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        library: client,
        events: {
          imported: (kept, failed) => {
            imported.push([kept, failed]);
          },
        },
      });
      const file = yield* skinFile(1, "a.png");
      const file2 = yield* skinFile(2, "b.png");
      store.selectFiles([
        file,
        file2,
        new File(["not a png"], "c.png", { type: "image/png" }),
      ]);
      yield* until(() => imported.length === 1);
      yield* until(() => store.getSnapshot().selection?.keep.kind === "kept");
      assert.deepEqual(imported, [[2, 1]]);
      assert.equal(store.getSnapshot().selection?.name, "a");
      const listing = yield* client.run(withLibrary((l) => l.list));
      assert.deepEqual(
        Arr.sort(
          listing.skins.map((skin) => skin.name),
          Order.String,
        ),
        ["a", "b"],
      );
      store.dispose();
    }),
);

effectTest(
  "a multi-file drop counts a first file that fails as not added",
  () =>
    Effect.gen(function* () {
      const client = yield* library();
      const imported: [number, number][] = [];
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        library: client,
        events: {
          imported: (kept, failed) => {
            imported.push([kept, failed]);
          },
        },
      });
      const file = yield* skinFile(2, "b.png");
      const file2 = yield* skinFile(3, "c.png");
      store.selectFiles([
        new File(["not a png"], "a.png", { type: "image/png" }),
        file,
        file2,
      ]);
      yield* until(() => imported.length === 1);
      assert.deepEqual(imported, [[2, 1]]);
      assert.equal(store.getSnapshot().selection?.keep.kind, "off");
      store.dispose();
    }),
);

effectTest(
  "without a library, a multi-file drop selects the first file and reports no import",
  () =>
    Effect.gen(function* () {
      const imported: [number, number][] = [];
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        events: {
          imported: (kept, failed) => {
            imported.push([kept, failed]);
          },
        },
      });
      const file = yield* skinFile(1, "a.png");
      const file2 = yield* skinFile(2, "b.png");
      store.selectFiles([file, file2]);
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      // Give a late import report time to arrive.
      yield* Effect.sleep(1);
      // The selection says the browser keeps nothing; the other files are not
      // counted as broken.
      assert.equal(store.getSnapshot().selection?.keep.kind, "off");
      assert.deepEqual(imported, []);
      store.dispose();
    }),
);

effectTest(
  "a change in another tab is offered, never swapped into the form",
  () =>
    Effect.gen(function* () {
      const factory = new IDBFactory();
      const tabA = yield* library(factory);
      const tabB = yield* library(factory);
      const store = new SkinSelectionStore({
        preview: autoPreview(),
        library: tabA,
      });
      const file2 = yield* skinFile(1);
      store.selectFiles([file2]);
      yield* until(() => store.getSnapshot().selection?.keep.kind === "kept");
      const selected = yield* Effect.fromNullishOr(
        store.getSnapshot().selection,
      );
      const selectedId = yield* Effect.fromNullishOr(selected.skinId);
      yield* tabB.run(withLibrary((l) => l.setVariant(selectedId, "slim")));
      store.refresh();
      yield* until(
        () => store.getSnapshot().selection?.keep.kind === "changed",
      );
      // The form still shows and sends the snapshot it had.
      assert.equal(store.getSnapshot().selection?.file, selected.file);
      assert.equal(store.getSnapshot().variant, "classic");
      store.useLatest();
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      assert.equal(store.getSnapshot().variant, "slim");
      assert.equal(store.getSnapshot().selection?.origin, "library");

      const latestId = yield* Effect.fromNullishOr(
        store.getSnapshot().selection?.skinId,
      );
      yield* tabB.run(withLibrary((l) => l.remove(latestId)));
      store.refresh();
      yield* until(
        () => store.getSnapshot().selection?.keep.kind === "removed",
      );
      assert.equal(store.getSnapshot().selection?.status, "ready");
      store.dispose();
    }),
);

effectTest(
  "a populated library stays unselected on startup and library updates",
  () =>
    Effect.gen(function* () {
      const client = yield* library();
      let imported = false;
      const seed = new SkinSelectionStore({
        preview: autoPreview(),
        library: client,
        events: {
          imported: () => {
            imported = true;
          },
        },
      });
      const file = yield* skinFile(1);
      const file2 = yield* skinFile(2);
      seed.selectFiles([file, file2]);
      yield* until(() => imported);
      seed.dispose();

      const preview = manualPreview();
      const store = new SkinSelectionStore({
        preview: preview.preview,
        library: client,
      });
      store.connect();
      yield* Effect.gen(function* () {
        const { skins } = yield* client.run(withLibrary((l) => l.list));
        assert.equal(skins.length, 2);
        assert.equal(store.getSnapshot().selection, null);

        const stored = yield* Effect.fromNullishOr(skins[0]);
        yield* client.run(
          withLibrary((l) => l.rename(stored.id, "Renamed skin")),
        );
        store.refresh();
        assert.equal(store.getSnapshot().selection, null);
        assert.equal(store.getSnapshot().previewUrl, null);
        assert.equal(preview.pending.length, 0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            store.dispose();
          }),
        ),
      );
    }),
);

effectTest(
  "a skin selected from the library is the stored current version",
  () =>
    Effect.gen(function* () {
      const client = yield* library();
      const keep = new SkinSelectionStore({
        preview: autoPreview(),
        library: client,
      });
      const file2 = yield* skinFile(5, "moss.png");
      keep.selectFiles([file2]);
      yield* until(() => keep.getSnapshot().selection?.keep.kind === "kept");
      keep.dispose();
      const [skin] = (yield* client.run(withLibrary((l) => l.list))).skins;
      assert.ok(skin);
      const store = new SkinSelectionStore({
        preview: autoPreview("classic"),
        library: client,
      });
      store.selectSkin({
        ...skin,
        current: { ...skin.current, variant: "slim" },
      });
      yield* until(() => store.getSnapshot().selection?.status === "ready");
      const selection = yield* Effect.fromNullishOr(
        store.getSnapshot().selection,
      );
      assert.equal(selection.skinId, skin.id);
      assert.equal(selection.keep.kind, "kept");
      assert.equal(store.getSnapshot().variant, "slim");
      const fileBytes = yield* bytes(selection.file);
      const skinBytes = yield* bytes(skin.current.png);
      assert.deepEqual(fileBytes, skinBytes);
      store.dispose();
    }),
);

effectTest(
  "a generation result belongs to the exact snapshot and options",
  () =>
    Effect.gen(function* () {
      const file = yield* skinFile(1);
      const input = {
        purpose: "skin-url" as const,
        file,
        variant: "classic" as const,
        method: "axolotl",
        capeUuid: "none",
        name: "",
      };
      assert.equal(sameGenerationInput(input, { ...input }), true);
      for (const change of [
        { purpose: "createcustom" as const },
        { file: new File([file], file.name) },
        { variant: "slim" as const },
        { method: "mineskin" },
        { capeUuid: "cape" },
        { name: "lobby" },
      ])
        assert.equal(
          sameGenerationInput(input, { ...input, ...change }),
          false,
        );
    }),
);
