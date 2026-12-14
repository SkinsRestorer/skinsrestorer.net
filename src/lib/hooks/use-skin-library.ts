"use client";

import type { AnalyticsEvents } from "@/lib/analytics-events";
import {
  errorMessage,
  message,
  type Message,
  type Translator,
} from "@/lib/messages";

import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { DateTime, Effect, Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { analytics } from "@/lib/analytics";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { browserStorage, readDraft } from "../skin-draft";
import {
  browserLibrary,
  migrateLegacyDraft,
  withLibrary,
  type LibraryClient,
  type MigrationResult,
} from "../skin-library-client";
import {
  skinFileName,
  type SkinLibrary,
  SkinLibraryError,
  type DamagedRecord,
  type LibraryListing,
  type RemovedSkin,
  type StoredSkin,
} from "../skin-library";
import { appRuntime } from "../atom-runtime";
import { abortable } from "../latest-effect";
import { useLocale, useNotificationT } from "@/lib/i18n-react";

export type LibraryState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly listing: LibraryListing }
  | {
      readonly status: "unavailable";
      readonly message: Message;
      /** Only a page reload can open the library again. */
      readonly reload?: boolean;
    };

interface MigrationInput {
  readonly client: LibraryClient;
  readonly t: Translator;
  readonly locale: string;
}

/**
 * Moves the old editor draft into the library. The hook starts it once per
 * page load, and it stays alive so a later Studio visit reuses its result.
 */
const migrationAtom = Atom.keepAlive(
  Atom.fn(({ client, t, locale }: MigrationInput) =>
    Effect.suspend(() => {
      const storage = browserStorage();
      return migrateLegacyDraft(client, storage, {
        name: (updatedAt) =>
          t("library.recoveredDraftName", {
            date: localDate(updatedAt, locale),
          }),
      }).pipe(
        // The library could not open or write. A readable old draft is still
        // in place, so the page offers it as a download.
        Effect.catch(() =>
          readDraft(storage).pipe(
            Effect.map((draft): MigrationResult =>
              draft.status === "found"
                ? { status: "unmoved" }
                : { status: "unavailable" },
            ),
          ),
        ),
      );
    }),
  ),
);

/** The day of `millis` in the visitor's time zone and language. */
function localDate(millis: number, locale: string) {
  return Option.match(DateTime.make(millis), {
    onNone: () => String(millis),
    onSome: (date) => DateTime.formatLocal(date, { locale }),
  });
}

/** Another tab upgraded or closed the database for this page. */
function needsReload(cause: unknown) {
  return (
    Schema.is(SkinLibraryError)(cause) &&
    (cause.reason === "closed" || cause.reason === "newer")
  );
}

export function skinChanged(skin: StoredSkin) {
  return (
    skin.current.hash !== skin.original.hash ||
    skin.current.variant !== skin.original.variant
  );
}

/**
 * Save `png` through a temporary link. The link's URL is released once the
 * browser has started the download.
 */
export const downloadSkinEffect = Effect.fn("downloadSkin")(
  (png: Blob, name: string) =>
    Effect.acquireUseRelease(
      Effect.sync(() => URL.createObjectURL(png)),
      (url) =>
        Effect.sync(() => {
          const link = document.createElement("a");
          link.href = url;
          link.download = skinFileName(name);
          link.click();
          void analytics.capture("skin_library_action_completed", {
            action: "download",
          });
        }).pipe(Effect.andThen(Effect.yieldNow)),
      (url) =>
        Effect.sync(() => {
          URL.revokeObjectURL(url);
        }),
    ),
);

/**
 * Downloads run side by side and finish even when the component that asked
 * for them unmounts, so every link URL is released.
 */
const downloadSkinAtom = Atom.keepAlive(
  appRuntime.fn(
    ({ png, name }: { readonly png: Blob; readonly name: string }) =>
      downloadSkinEffect(png, name),
    { concurrent: true },
  ),
);

/** Save a skin PNG under its file name. */
export function useDownloadSkin() {
  const download = useAtomSet(downloadSkinAtom);
  return useCallback(
    (png: Blob, name: string) => {
      download({ png, name });
    },
    [download],
  );
}

/**
 * Library events since the listing atom first read them. The subscription
 * ends when nothing reads the listing.
 */
const libraryEventsAtom = Atom.family((client: LibraryClient) =>
  Atom.readable((get) => {
    let events = { changes: 0, closed: false };
    get.addFinalizer(
      client.subscribe((event) => {
        if (event.type === "closed") events = { ...events, closed: true };
        // Draft writes do not change the skins this list shows.
        else if (event.type === "changed")
          events = { ...events, changes: events.changes + 1 };
        else return;
        get.setSelf(events);
      }),
    );
    return events;
  }),
);

/**
 * The skins in this browser, read after the draft migration. A change in
 * this or another tab reads them again and interrupts an older read.
 */
const listingAtom = Atom.family((client: LibraryClient) =>
  Atom.make((get): Effect.Effect<LibraryState> => {
    if (get(libraryEventsAtom(client)).closed)
      return Effect.succeed({
        status: "unavailable",
        message: message("library.anotherTabUpdatedSkinsReloadPage"),
        reload: true,
      });
    return get.result(migrationAtom).pipe(
      Effect.andThen(
        abortable((signal) =>
          client.run(
            withLibrary((l) => l.list),
            signal,
          ),
        ),
      ),
      Effect.match({
        onSuccess: (listing): LibraryState => ({ status: "ready", listing }),
        onFailure: ({ cause }): LibraryState => ({
          status: "unavailable",
          message: errorMessage(cause),
          reload: needsReload(cause),
        }),
      }),
    );
  }),
);

/** Server rendering and hydration show the library as loading. */
const pendingAtom = Atom.readable(() => AsyncResult.initial<LibraryState>());

const subscribeNever = () => () => {};
const loading: LibraryState = { status: "loading" };

/**
 * The skins kept in this browser. Reads refresh after every change in this
 * or another tab; a superseded read never replaces a newer one.
 */
export function useSkinLibrary() {
  const t = useNotificationT();
  const locale = useLocale();
  // The library exists only in the browser, after hydration.
  const client = useSyncExternalStore(
    subscribeNever,
    browserLibrary,
    (): undefined => undefined,
  );
  const [migration, migrate] = useAtom(migrationAtom);
  const listing = useAtomValue(client ? listingAtom(client) : pendingAtom);
  const unstarted = AsyncResult.isInitial(migration) && !migration.waiting;
  useEffect(() => {
    if (client && unstarted) migrate({ client, t, locale });
  }, [client, unstarted, migrate, t, locale]);
  const state = AsyncResult.isSuccess(listing) ? listing.value : loading;
  const migrated = AsyncResult.isSuccess(migration)
    ? migration.value
    : undefined;

  /**
   * Run one library action from an event handler. A failure shows a toast,
   * and the result is then undefined.
   */
  const act = useCallback(
    <A, E>(
      action: AnalyticsEvents["skin_library_action_completed"]["action"],
      effect: Effect.Effect<A, E, SkinLibrary>,
    ): Promise<A | undefined> => {
      if (!client) return Promise.resolve(undefined);
      // The rejection also covers a library that could not open.
      return client
        .run(
          effect.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                void analytics.capture("skin_library_action_completed", {
                  action,
                });
              }),
            ),
          ),
        )
        .catch((cause: unknown) => {
          toast.error(t.error(cause));
          return undefined;
        });
    },
    [client, t],
  );

  const actions = {
    rename: (id: string, name: string) =>
      act(
        "rename",
        withLibrary((l) => l.rename(id, name)),
      ),
    duplicate: (id: string) =>
      act(
        "duplicate",
        withLibrary((l) => l.duplicate(id, locale)),
      ).then((copy) => {
        if (copy) toast(t("library.skinDuplicated", { name: copy.name }));
        return copy;
      }),
    /** `onRestored` runs after Undo puts the skin back. */
    remove: (id: string, onRestored?: (skin: StoredSkin) => void) =>
      act(
        "remove",
        withLibrary((l) => l.remove(id)),
      ).then((removed): RemovedSkin | undefined => {
        if (!removed) return undefined;
        toast(t("library.skinRemoved"), {
          action: {
            label: t("common.undo"),
            onClick: () =>
              void act(
                "restore",
                withLibrary((l) => l.restore(removed)).pipe(
                  Effect.as(removed.skin),
                ),
              ).then((skin) => {
                if (skin) onRestored?.(skin);
              }),
          },
        });
        return removed;
      }),
    revert: (id: string) =>
      act(
        "revert",
        withLibrary((l) => l.revert(id)),
      ).then((reverted): StoredSkin | undefined => {
        if (!reverted) return undefined;
        toast(t("library.skinReverted"), {
          action: {
            label: t("common.undo"),
            onClick: () =>
              void act(
                "undo_revert",
                withLibrary((l) => l.setContent(id, reverted.previous)),
              ),
          },
        });
        return reverted.skin;
      }),
    removeDamaged: (record: DamagedRecord) =>
      act(
        "remove_damaged",
        withLibrary((l) => l.removeDamaged(record)),
      ),
  };

  return { client, state, migrated, actions };
}
