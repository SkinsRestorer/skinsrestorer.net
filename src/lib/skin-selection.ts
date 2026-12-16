import { runBrowserSync } from "@/lib/browser-runtime";
import { errorMessage, message, type Message } from "@/lib/messages";
import { Deferred, Effect, Result, Schema } from "effect";
import { abortable, BackgroundEffects, LatestEffect } from "./latest-effect";
import { readPngSize } from "./png";
import type { SkinImageError, SkinImages, SkinVariant } from "./skin";
import type { StudioPurpose } from "./studio";
import { withLibrary, type LibraryClient } from "./skin-library-client";
import {
  cleanSkinName,
  isEditableContent,
  prepareSkinContent,
  SkinLibrary,
  SkinNotFoundError,
  skinFile,
  type StoredSkin,
} from "./skin-library";

export type SelectionOrigin = "file" | "library" | "editor" | "gallery";

/** Whether the selected skin is also kept in this browser. */
type KeepState =
  | { readonly kind: "saving" | "kept" | "removed" | "catalog" }
  | { readonly kind: "changed"; readonly latest: StoredSkin }
  | { readonly kind: "off"; readonly message: Message };

/**
 * The form's skin. `file` is an in-memory copy made when the skin was chosen.
 * The preview shows it and generation sends it. Later changes to the library
 * record never change it; the picker offers the new version instead.
 */
export interface SelectedSkin {
  readonly token: number;
  readonly file: File;
  readonly name: string;
  readonly origin: SelectionOrigin;
  readonly galleryId?: string | undefined;
  readonly status: "checking" | "ready" | "invalid";
  readonly error?: Message;
  readonly skinId?: string | undefined;
  readonly revision?: number | undefined;
  readonly hash?: string | undefined;
  readonly width?: number;
  readonly height?: number;
  readonly keep: KeepState;
}

export interface SkinSelectionState {
  readonly selection: SelectedSkin | null;
  readonly variant: SkinVariant;
  readonly previewUrl: string | null;
}

export interface PreviewEvents {
  readonly preview: (url: string) => void;
  readonly detected: (variant: SkinVariant) => void;
  readonly failed: (cause: SkinImageError) => void;
}

export interface SkinSelectionDeps {
  /** Show the file and detect its model. Keeps running until interrupted. */
  readonly preview: (
    file: File,
    events: PreviewEvents,
  ) => Effect.Effect<void, SkinImageError, SkinImages>;
  readonly library?: LibraryClient | undefined;
  readonly events?: {
    readonly failed?: (token: number, message: Message) => void;
    readonly imported?: (kept: number, failed: number) => void;
  };
}

export interface SelectOptions {
  readonly origin: SelectionOrigin;
  readonly galleryId?: string | undefined;
  /** A model chosen by the user, for example in the editor or the library. */
  readonly variant?: SkinVariant;
  readonly name?: string;
  readonly link?: {
    readonly skinId: string;
    readonly revision: number;
    readonly hash: string;
  };
}

/**
 * Owns the selected skin of one Upload or Generator form. Selection never
 * waits for the library: the library only adds an id to the current
 * selection when its background write finishes. A newer request interrupts
 * the older detection, model save, or check, and every late result checks the
 * selection token, so an old file, detection, or write cannot replace a newer
 * choice.
 */
export class SkinSelectionStore {
  private readonly deps: SkinSelectionDeps;
  private state: SkinSelectionState = {
    selection: null,
    variant: "classic",
    previewUrl: null,
  };
  private readonly listeners = new Set<() => void>();
  private readonly detection = new LatestEffect();
  private readonly variantSync = new LatestEffect();
  private readonly check = new LatestEffect();
  /** Library writes that finish even when another skin is selected. */
  private readonly writes = new BackgroundEffects();
  private token = 0;
  /** The user picked a model after the current selection started. */
  private variantChosen = false;
  private variantPending = false;
  private stopLibrary: (() => void) | undefined;
  /** Reports whether the first file of a multi-file drop was kept. */
  private firstKept:
    | { readonly token: number; readonly done: (kept: boolean) => void }
    | undefined;

  constructor(deps: SkinSelectionDeps) {
    this.deps = deps;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  /** Watch the library for changes to the selected skin. */
  connect() {
    this.stopLibrary?.();
    this.stopLibrary = this.deps.library?.subscribe((event) => {
      // Draft writes do not change the selected skin.
      if (event.type !== "sessions") this.refresh();
    });
    return () => {
      this.dispose();
    };
  }

  dispose() {
    this.stopLibrary?.();
    this.stopLibrary = undefined;
    this.detection.cancel();
    this.variantSync.cancel();
    this.check.cancel();
    this.takeFirstKept()?.(false);
  }

  /** Take the first-file report, for any selection or only for `token`. */
  private takeFirstKept(token?: number) {
    const pending = this.firstKept;
    if (!pending || (token !== undefined && pending.token !== token))
      return undefined;
    this.firstKept = undefined;
    return pending.done;
  }

  private set(next: Partial<SkinSelectionState>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  private update(token: number, change: Partial<SelectedSkin>) {
    const selection = this.state.selection;
    if (!selection || selection.token !== token) return false;
    this.set({ selection: { ...selection, ...change } });
    return true;
  }

  /**
   * Select files from the drop zone. The first one is selected at once. The
   * others are only kept in the library; nothing is generated for them.
   * Without a library, the selection already says that nothing is kept.
   */
  selectFiles(files: readonly File[]) {
    const [first, ...rest] = files;
    if (!first) return;
    this.select(first, { origin: "file" });
    const library = this.deps.library;
    if (rest.length === 0 || !library) return;
    const firstKept = runBrowserSync(Deferred.make<boolean>());
    this.firstKept = {
      token: this.token,
      done: (kept) => {
        firstKept.pipe(Deferred.succeed(kept), runBrowserSync);
      },
    };
    this.writes.run(
      Effect.all(
        [
          Deferred.await(firstKept),
          Effect.forEach(
            rest,
            (file) => keepFile(library, file).pipe(Effect.result),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.flatMap(([keptFirst, results]) =>
          Effect.sync(() => {
            const kept =
              results.filter((r) => Result.isSuccess(r)).length +
              (keptFirst ? 1 : 0);
            this.deps.events?.imported?.(kept, files.length - kept);
          }),
        ),
      ),
    );
  }

  select(file: File, options: SelectOptions) {
    // A newer selection stops the first file of a drop before it is kept.
    this.takeFirstKept()?.(false);
    const token = ++this.token;
    this.detection.cancel();
    this.variantSync.cancel();
    this.check.cancel();
    this.variantChosen = false;
    this.variantPending = false;
    const library = this.deps.library;
    this.set({
      selection: {
        token,
        file,
        name: options.name ?? cleanSkinName(file.name),
        origin: options.origin,
        galleryId: options.origin === "gallery" ? options.galleryId : undefined,
        status: "checking",
        skinId: options.link?.skinId,
        revision: options.link?.revision,
        hash: options.link?.hash,
        keep:
          options.origin === "gallery"
            ? { kind: "catalog" }
            : options.link
              ? { kind: "kept" }
              : library
                ? { kind: "saving" }
                : {
                    kind: "off",
                    message: message("common.browserCannotKeepSkins"),
                  },
      },
      previewUrl: null,
    });
    const fail = (cause: unknown) => {
      const error = errorMessage(cause, "common.failedLoadImage");
      this.update(token, { status: "invalid", error });
      this.deps.events?.failed?.(token, error);
      this.takeFirstKept(token)?.(false);
    };
    this.detection.start(
      Effect.gen({ self: this }, function* () {
        // An in-memory copy: a later change to the file on disk cannot change
        // what the form shows or sends.
        const bytes = yield* abortable(() => file.arrayBuffer());
        const snapshot = new File([bytes], file.name, {
          type: "image/png",
          lastModified: file.lastModified,
        });
        const size = pngSize(new Uint8Array(bytes));
        yield* this.deps.preview(snapshot, {
          preview: (url) => {
            if (this.state.selection?.token === token)
              this.set({ previewUrl: url });
          },
          detected: (detected) => {
            const variant = this.variantChosen
              ? this.state.variant
              : (options.variant ?? detected);
            if (
              !this.update(token, {
                file: snapshot,
                status: "ready",
                ...size,
              })
            )
              return;
            this.set({ variant });
            if (options.link) this.touch(options.link.skinId);
            else if (options.origin !== "gallery")
              this.keepSelection(token, snapshot, variant);
          },
          failed: fail,
        });
      }).pipe(
        Effect.catchTags({
          PromiseRejection: (error) =>
            Effect.sync(() => {
              fail(error.cause);
            }),
          SkinImageError: (error) =>
            Effect.sync(() => {
              fail(error);
            }),
        }),
      ),
    );
  }

  selectSkin(skin: StoredSkin, origin: SelectionOrigin = "library") {
    this.select(skinFile(skin), {
      origin,
      name: skin.name,
      variant: skin.current.variant,
      link: {
        skinId: skin.id,
        revision: skin.revision,
        hash: skin.current.hash,
      },
    });
  }

  clear() {
    this.takeFirstKept()?.(false);
    this.token++;
    this.detection.cancel();
    this.variantSync.cancel();
    this.check.cancel();
    this.set({ selection: null, previewUrl: null });
  }

  /** The user picked a model. It is saved to the kept skin in the background. */
  setVariant(variant: SkinVariant) {
    this.variantChosen = true;
    this.set({ variant });
    const selection = this.state.selection;
    if (
      !selection?.skinId ||
      selection.status !== "ready" ||
      selection.keep.kind !== "kept"
    )
      return;
    this.syncVariant(selection.token, selection.skinId, variant);
  }

  /** Use the newer version of the selected skin from the library. */
  useLatest() {
    const keep = this.state.selection?.keep;
    if (keep?.kind === "changed") this.selectSkin(keep.latest);
  }

  /** Check the selected skin after a change in this or another tab. */
  refresh() {
    const selection = this.state.selection;
    const library = this.deps.library;
    if (!selection?.skinId || !library) return;
    const { token, skinId } = selection;
    this.check.start(
      library.run(getSkin(skinId)).pipe(
        Effect.match({
          onSuccess: (skin) => {
            const current = this.state.selection;
            if (!current || current.token !== token) return;
            if (!skin) {
              this.update(token, {
                keep: { kind: "removed" },
                skinId: undefined,
              });
              return;
            }
            const sameModel =
              this.variantPending ||
              skin.current.variant === this.state.variant;
            if (skin.current.hash === current.hash && sameModel)
              this.update(token, {
                name: skin.name,
                revision: skin.revision,
                keep: { kind: "kept" },
              });
            else
              this.update(token, {
                name: skin.name,
                keep: { kind: "changed", latest: skin },
              });
          },
          onFailure: () => {},
        }),
      ),
    );
  }

  private touch(id: string) {
    const library = this.deps.library;
    if (library)
      this.writes.run(
        library
          .run(withLibrary((store) => store.touch(id)))
          .pipe(
            Effect.catch(() => Effect.logDebug("Skin history update failed")),
          ),
      );
  }

  private syncVariant(token: number, skinId: string, variant: SkinVariant) {
    const library = this.deps.library;
    if (!library) return;
    this.variantPending = true;
    this.variantSync.start(
      library
        .run(withLibrary((store) => store.setVariant(skinId, variant)))
        .pipe(
          Effect.match({
            onSuccess: (skin) => {
              this.variantPending = false;
              if (this.state.variant !== variant) return;
              this.update(token, { revision: skin.revision });
            },
            onFailure: (cause) => {
              this.variantPending = false;
              if (Schema.is(SkinNotFoundError)(cause))
                this.update(token, {
                  keep: { kind: "removed" },
                  skinId: undefined,
                });
            },
          }),
        ),
    );
  }

  private keepSelection(token: number, file: File, variant: SkinVariant) {
    // The write finishes even when another skin is selected meanwhile.
    const reportKept = this.takeFirstKept(token);
    const library = this.deps.library;
    if (!library) {
      reportKept?.(false);
      return;
    }
    this.writes.run(
      keepFile(library, file, variant).pipe(
        Effect.match({
          onSuccess: ({ skin }) => {
            reportKept?.(true);
            const linked = this.update(token, {
              name: skin.name,
              skinId: skin.id,
              revision: skin.revision,
              hash: skin.current.hash,
              keep: { kind: "kept" },
            });
            // The user may have picked another model while the skin was kept.
            if (linked && this.state.variant !== skin.current.variant)
              this.syncVariant(token, skin.id, this.state.variant);
          },
          onFailure: (cause) => {
            reportKept?.(false);
            this.update(token, {
              keep: {
                kind: "off",
                message: errorMessage(cause, "common.notKept"),
              },
            });
          },
        }),
      ),
    );
  }
}

/** Add a file to the library, or find the copy that is already there. */
const keepFile = (
  library: LibraryClient,
  file: Blob & { name?: string },
  variant?: SkinVariant,
) =>
  library.run(
    Effect.gen(function* () {
      const content = yield* prepareSkinContent(file, variant);
      const store = yield* SkinLibrary;
      return yield* store.add(
        {
          name: cleanSkinName(file.name ?? "Skin"),
          content,
          source: { kind: "file" },
        },
        { dedupe: true },
      );
    }),
  );

const getSkin = (id: string) =>
  withLibrary((library) =>
    library.get(id).pipe(
      Effect.map((skin): StoredSkin | undefined => skin),
      Effect.catchTag("SkinNotFoundError", () => Effect.undefined),
    ),
  );

export function selectionEditable(selection: SelectedSkin | null) {
  if (selection?.status !== "ready") return false;
  if (selection.width === undefined || selection.height === undefined)
    return true;
  return isEditableContent({
    width: selection.width,
    height: selection.height,
  });
}

function pngSize(bytes: Uint8Array) {
  return Result.getOrElse(readPngSize(bytes), () => ({}));
}

/** Everything a generation result depends on. */
export interface GenerationInput {
  /** `/skin url` or `/sr createcustom`. */
  readonly purpose: StudioPurpose;
  readonly file: File;
  readonly variant: SkinVariant;
  readonly method: string;
  readonly capeUuid: string;
  readonly name: string;
}

/**
 * A result belongs to the exact snapshot and options that produced it. The
 * file is compared by identity: each selection owns a new in-memory copy.
 */
export function sameGenerationInput(a: GenerationInput, b: GenerationInput) {
  return (
    a.purpose === b.purpose &&
    a.file === b.file &&
    a.variant === b.variant &&
    a.method === b.method &&
    a.capeUuid === b.capeUuid &&
    a.name === b.name
  );
}
