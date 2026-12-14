import { Effect, type Layer, ManagedRuntime, Option } from "effect";
import {
  DRAFT_KEY,
  discardDraft,
  readDraft,
  type KeyValueStorage,
} from "./skin-draft";
import { exportSkinPng } from "./skin-document";
import { abortable } from "./latest-effect";
import {
  LIBRARY_CHANNEL,
  prepareSkinContent,
  SkinLibrary,
  skinLibraryLayer,
  type LibraryEvent,
  type SkinLibraryError,
} from "./skin-library";

/**
 * Run library effects at framework boundaries. One runtime owns the database
 * connection for the page. If the database cannot open, every call fails with
 * the same SkinLibraryError and the page keeps working without it.
 */
export interface LibraryClient {
  run: <A, E>(
    effect: Effect.Effect<A, E, SkinLibrary>,
    signal?: AbortSignal,
  ) => Promise<A>;
  subscribe: (listener: (event: LibraryEvent) => void) => () => void;
  dispose: () => Promise<void>;
}

export function createLibraryClient(
  layer: Layer.Layer<SkinLibrary, SkinLibraryError>,
): LibraryClient {
  const runtime = ManagedRuntime.make(layer);
  return {
    run: (effect, signal) =>
      runtime.runPromise(effect, { signal }).catch((cause: unknown) => {
        signal?.throwIfAborted();
        throw cause;
      }),
    subscribe: (listener) => {
      let active = true;
      let unsubscribe: (() => void) | undefined;
      runtime
        .runPromise(
          Effect.gen(function* () {
            const library = yield* SkinLibrary;
            return library.subscribe(listener);
          }),
        )
        .then(
          (stop) => {
            if (active) unsubscribe = stop;
            else stop();
          },
          () => {},
        );
      return () => {
        active = false;
        unsubscribe?.();
      };
    },
    dispose: () => runtime.dispose(),
  };
}

/** Run one library operation. */
export const withLibrary = <A, E>(
  f: (library: SkinLibrary["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const library = yield* SkinLibrary;
    return yield* f(library);
  });

let browserClient: LibraryClient | undefined;

/** The page's library, or undefined during server rendering. */
export function browserLibrary(): LibraryClient | undefined {
  if (typeof window === "undefined") return undefined;
  if (!browserClient) {
    let factory: IDBFactory | undefined;
    try {
      // Some private browsing modes leave indexedDB unset.
      const available: unknown = globalThis.indexedDB;
      factory = available instanceof IDBFactory ? available : undefined;
    } catch {
      factory = undefined;
    }
    browserClient = createLibraryClient(
      skinLibraryLayer({
        factory: factory ?? unavailableFactory,
        channel: () =>
          typeof BroadcastChannel === "undefined"
            ? undefined
            : new BroadcastChannel(LIBRARY_CHANNEL),
      }),
    );
  }
  return browserClient;
}

const unavailableFactory: Pick<IDBFactory, "open"> = {
  open: () => {
    throw new DOMException("IndexedDB is not available.", "SecurityError");
  },
};

export type MigrationResult =
  | { readonly status: "none" | "migrated" | "unavailable" }
  | { readonly status: "corrupt" | "newer" }
  /** The old draft is readable, but the library could not keep it. */
  | { readonly status: "unmoved" };

const result = (status: MigrationResult["status"]): MigrationResult => ({
  status,
});

/**
 * Move the old single editor draft into the library. The skin id comes from
 * the draft text, so two tabs that migrate at once add one skin. The old key
 * is removed only after the transaction commits. A damaged or newer draft is
 * left in place.
 *
 * The site stopped writing this draft on 2026-11-09. Delete the migration,
 * `skin-draft.ts`, and the "unmoved" Studio notice once visitors from before
 * then are unlikely to return.
 */
export const migrateLegacyDraft = Effect.fn("SkinLibrary.migrateLegacyDraft")(
  function* (
    client: LibraryClient,
    storage: KeyValueStorage | undefined,
    options: {
      /** The localized skin name, from the draft's last change time. */
      readonly name: (updatedAt: number) => string;
    },
  ) {
    // Decode and identify the same snapshot, even if an older tab still writes
    // legacy drafts while the PNG is being decoded or the database opens.
    const read = Option.liftThrowable(
      () => storage?.getItem(DRAFT_KEY) ?? null,
    )();
    if (Option.isNone(read)) return result("unavailable");
    const raw = read.value;
    if (raw === null) return result("none");
    const draft = yield* readDraft({ getItem: () => raw });
    if (draft.status === "corrupt" || draft.status === "newer")
      return result(draft.status);
    if (draft.status !== "found") return result("none");
    const id = `draft-${yield* textHash(raw)}`;
    const name = options.name(draft.updatedAt);
    const { created } = yield* abortable(() =>
      client.run(
        Effect.gen(function* () {
          const library = yield* SkinLibrary;
          const png = yield* exportSkinPng(draft.document.pixels);
          const content = yield* prepareSkinContent(
            new Blob([png], { type: "image/png" }),
            draft.document.variant,
          );
          return yield* library.migrate({
            id,
            createdAt: draft.updatedAt,
            skin: {
              name,
              content,
              source: { kind: "migrated-draft" },
            },
          });
        }),
      ),
    );
    // The migrated snapshot is safe; leave the legacy draft if unreadable.
    const current = Option.liftThrowable(() => storage?.getItem(DRAFT_KEY))();
    if (Option.contains(current, raw)) discardDraft(storage);
    // Another tab may have moved the same draft first.
    return result(created ? "migrated" : "none");
  },
);

const textHash = (text: string) =>
  abortable(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
    ),
  );
