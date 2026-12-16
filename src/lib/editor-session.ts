import {
  holdBrowserLock,
  newBrowserId,
  runBrowserSync,
} from "@/lib/browser-runtime";
import { errorMessage, message, type Message } from "@/lib/messages";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Result,
  Schema,
  Semaphore,
} from "effect";
import {
  abortable,
  BackgroundEffects,
  PromiseRejection,
  rejectionCause,
} from "./latest-effect";
import { encodePngSync } from "./png";
import type { SkinVariant } from "./skin";
import {
  exportSkinPng,
  importSkinPng,
  type SkinDocument,
} from "./skin-document";
import type { SkinEditorStore } from "./skin-editor-store";
import { SKIN_SIZE } from "./skin-regions";
import { withLibrary, type LibraryClient } from "./skin-library-client";
import type { Locale } from "./i18n";
import {
  copyName,
  prepareSkinContent,
  skinFileName,
  SkinChangedError,
  SkinLibraryError,
  SkinNotFoundError,
  type EditSession,
  type SkinContent,
  type StoredSkin,
} from "./skin-library";

/** The skin an editor works on. Without `skinId`, saving creates a skin. */
export interface EditTarget {
  readonly skinId?: string | undefined;
  /** The skin revision this work started from. */
  readonly baseRevision?: number | undefined;
  readonly name: string;
}

/**
 * `saved` means a draft of this session was written. It stays set while
 * later changes wait for the next write, and ends with the session.
 */
type DraftStatus =
  | { readonly kind: "idle" | "saved" }
  | { readonly kind: "off"; readonly message: Message };

/**
 * The result of continuing a recovered draft. `superseded` means the editor
 * started other work while the draft was read, so the draft was left alone.
 */
export type ContinueResult = "continued" | "missing" | "superseded";

export interface EditorSessionState {
  readonly target: EditTarget;
  readonly sessionId: string;
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly drafts: DraftStatus;
  /** Unsaved work from earlier visits or other tabs that can be continued. */
  readonly recovery: readonly EditSession[];
  /** Why the last recovery read failed, while the library still works. */
  readonly recoveryError?: Message | undefined;
  /**
   * Ids of recovery drafts whose skin was removed, for example in another
   * tab. Continuing or saving such a draft creates a new skin.
   */
  readonly orphans: readonly string[];
}

export type SaveResult =
  | {
      readonly kind: "saved";
      readonly file: File;
      readonly name: string;
      readonly variant: SkinVariant;
      /** Undefined when the browser could not keep the skin. */
      readonly skin?: StoredSkin | undefined;
    }
  | { readonly kind: "changed"; readonly skin: StoredSkin }
  | { readonly kind: "removed" }
  | { readonly kind: "failed"; readonly message: Message };

const SAVE_DELAY_MS = 500;

/** Each open editor holds a Web Lock with this prefix and its session id. */
const SESSION_LOCK = "skinsrestorer-session:";

/** The parts of the Web Locks API that mark live editor sessions. */
export interface SessionLocks {
  request: (name: string, callback: () => Promise<void>) => Promise<void>;
  query: () => Promise<LockManagerSnapshot>;
}

/** Run `callback` after `ms` milliseconds. Returns a function that cancels it. */
export type Timer = (callback: () => void, ms: number) => () => void;

interface EditorSessionOptions {
  readonly id?: () => string;
  readonly saveDelayMs?: number;
  /** Schedules autosave. An Effect sleep on the session's runtime by default. */
  readonly schedule?: Timer;
  /**
   * Reads the visitor's current language, for copy names. English by
   * default.
   */
  readonly locale?: (() => Locale) | undefined;
  /**
   * Marks the sessions of open editors, so other tabs do not offer them
   * for recovery. The browser's Web Locks by default, when it has them.
   */
  readonly locks?: SessionLocks | undefined;
}

function browserLocks(): SessionLocks | undefined {
  return Result.getOrUndefined(
    Result.try(() =>
      typeof navigator === "undefined" ? undefined : navigator.locks,
    ),
  );
}

/** A held session lock. */
interface SessionLock {
  /** Let the lock go. */
  readonly release: () => void;
  /** Ends once the lock is free, so other editors can see the session's draft. */
  readonly free: Effect.Effect<void>;
}

/**
 * Connect a SkinEditorStore to the library. Autosave writes only this
 * editor's own session record and never changes a skin. A skin changes only
 * through `save`, `saveCopy`, or `discard`, which the user chooses.
 */
export class EditorSession {
  private readonly store: SkinEditorStore;
  private readonly library: LibraryClient | undefined;
  private readonly options: EditorSessionOptions;
  private state: EditorSessionState;
  private readonly listeners = new Set<() => void>();
  private base: SkinDocument;
  private clean: number;
  /**
   * Cancels the draft write scheduled after the last change. The schedule
   * only decides when `flush` runs; the queue below owns every write.
   */
  private stopAutosave: (() => void) | undefined;
  /** Session writes and saves run one at a time, in order. */
  private readonly queue = runBrowserSync(Semaphore.make(1));
  /** Work that outlives its caller, such as autosave and lock releases. */
  private readonly background = new BackgroundEffects();
  private readonly stopStore: () => void;
  /** The library failed to open, so saves return the PNG only. */
  private unavailable = false;
  private readonly locks: SessionLocks | undefined;
  /** The lock of the current session id. */
  private currentLock: SessionLock | undefined;
  /** Someone shows the recovery list, so it follows released sessions. */
  private recoveryShown = false;
  private disposed = false;
  /** Draft writes get increasing numbers, so an older one cannot win. */
  private writes = 0;
  /** The newest draft write that has started, for each session. */
  private readonly started = new Map<
    string,
    { readonly write: number; readonly written: Deferred.Deferred<boolean> }
  >();
  /** Draft writes that have started and not yet ended. */
  private readonly writing = new Set<Deferred.Deferred<boolean>>();
  /** Changes whenever the editor starts other work. */
  private generation = 0;
  /** Completes to cancel a recovery read that a newer one replaced. */
  private recoveryRead: Deferred.Deferred<undefined> | undefined;

  constructor(
    store: SkinEditorStore,
    library: LibraryClient | undefined,
    options: EditorSessionOptions = {},
  ) {
    this.store = store;
    this.library = library;
    this.options = options;
    this.locks = "locks" in options ? options.locks : browserLocks();
    this.base = store.document();
    this.clean = store.getSnapshot().revision;
    this.state = {
      target: { name: "New skin" },
      sessionId: this.claim(this.newId()),
      dirty: false,
      busy: false,
      drafts: library
        ? { kind: "idle" }
        : { kind: "off", message: message("library.draftsUnavailable") },
      recovery: [],
      orphans: [],
    };
    let revision = store.getSnapshot().revision;
    this.stopStore = store.subscribe(() => {
      const snapshot = store.getSnapshot();
      if (snapshot.revision !== revision) {
        revision = snapshot.revision;
        this.set({ dirty: revision !== this.clean });
      }
      // No draft writes during a stroke; the stroke's end schedules one.
      if (this.state.dirty && !snapshot.painting) this.scheduleAutosave();
      else this.cancelAutosave();
    });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  /**
   * Start `effect` now, in the caller's task, so work before its first wait
   * starts at once. The result waits for it; interrupting the wait does not
   * stop the work.
   */
  private startNow<A>(effect: Effect.Effect<A>) {
    const done = runBrowserSync(Deferred.make<A>());
    this.background.run(Deferred.into(effect, done));
    return Deferred.await(done);
  }

  /**
   * Stop following the store. The effect ends after the last write. The
   * session's lock lasts until then, so another tab cannot continue the
   * draft while it is still being written.
   */
  dispose(): Effect.Effect<boolean> {
    return Effect.suspend(() => this.close());
  }

  private close() {
    const written = this.startNow(this.flush());
    this.disposed = true;
    this.stopStore();
    if (this.recoveryRead)
      this.recoveryRead.pipe(Deferred.succeed(undefined), runBrowserSync);
    this.releaseAfterWrites();
    return written;
  }

  private scheduleAutosave() {
    this.cancelAutosave();
    const schedule = this.options.schedule ?? this.sleep;
    this.stopAutosave = schedule(() => {
      this.stopAutosave = undefined;
      this.background.run(this.flush());
    }, this.options.saveDelayMs ?? SAVE_DELAY_MS);
  }

  /**
   * A `Timer` on the session's runtime boundary: it waits for a cancel, and
   * runs `callback` when none arrives in time.
   */
  private readonly sleep: Timer = (callback, ms) => {
    const cancelled = runBrowserSync(Deferred.make<undefined>());
    this.background.run(
      Deferred.await(cancelled).pipe(
        Effect.timeoutOrElse({
          duration: ms,
          orElse: () => Effect.sync(callback),
        }),
      ),
    );
    return () => {
      cancelled.pipe(Deferred.succeed(undefined), runBrowserSync);
    };
  };

  private cancelAutosave() {
    this.stopAutosave?.();
    this.stopAutosave = undefined;
  }

  /**
   * Release the current session's lock once every write and delete that
   * has started or is queued ends. Until then, other tabs do not offer its
   * draft, so they cannot continue a draft that a pending write would bring
   * back under its old id.
   */
  private releaseAfterWrites() {
    const lock = this.currentLock;
    this.currentLock = undefined;
    if (!lock) return;
    const writing = [...this.writing];
    this.background.run(
      Effect.gen({ self: this }, function* () {
        // The queue serves in order, so this waits for the work queued so far.
        yield* this.enqueue(Effect.void);
        yield* Effect.forEach(writing, Deferred.await, {
          concurrency: "unbounded",
          discard: true,
        });
        yield* Effect.sync(lock.release);
        yield* lock.free;
        // The released session's draft, for example one kept on close, can
        // now be offered here too.
        if (this.recoveryShown && !this.disposed) yield* this.readRecovery();
      }),
    );
  }

  private newId() {
    return this.options.id?.() ?? newBrowserId();
  }

  /**
   * Hold the lock of a session id while this editor owns it. The lock ends
   * with the tab, so a closed tab's draft becomes recoverable.
   */
  private claim(id: string, lock = this.lock(id)) {
    this.releaseAfterWrites();
    this.currentLock = lock;
    return id;
  }

  /**
   * Request the lock of a session id. The result releases it and ends once
   * the lock is free.
   */
  private lock(id: string): SessionLock | undefined {
    const locks = this.locks;
    if (!locks) return undefined;
    const held = runBrowserSync(Deferred.make<undefined>());
    const release = () => {
      held.pipe(Deferred.succeed(undefined), runBrowserSync);
    };
    // The request ends after the callback's promise ends and the lock is
    // free. A request that fails holds nothing. It starts now, so the lock
    // is held before the caller moves a draft to this id.
    const free = runBrowserSync(Deferred.make<undefined>());
    this.background.run(
      abortable(() =>
        locks.request(`${SESSION_LOCK}${id}`, () =>
          held.pipe(Deferred.await, holdBrowserLock),
        ),
      ).pipe(
        Effect.catch(() => Effect.logDebug("Session cleanup failed")),
        Effect.ensuring(Deferred.succeed(free, undefined)),
      ),
    );
    return { release, free: Deferred.await(free) };
  }

  /** Session ids that an open editor in any tab owns. */
  private liveSessions() {
    const locks = this.locks;
    if (!locks) return Effect.succeed(new Set<string>());
    return abortable(() => locks.query()).pipe(
      Effect.map((snapshot) => {
        const live = new Set<string>();
        // A pending request also marks an editor that takes the session.
        for (const lock of [
          ...(snapshot.held ?? []),
          ...(snapshot.pending ?? []),
        ])
          if (lock.name?.startsWith(SESSION_LOCK))
            live.add(lock.name.slice(SESSION_LOCK.length));
        return live;
      }),
      // Without the lock list, every other draft is offered.
      Effect.orElseSucceed(() => new Set<string>()),
    );
  }

  /** A new session has no draft yet. */
  private draftsFor() {
    return this.state.drafts.kind === "saved"
      ? { kind: "idle" as const }
      : this.state.drafts;
  }

  private set(next: Partial<EditorSessionState>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  /** The queue only orders tasks. Each caller handles its own result. */
  private enqueue<A, E>(task: Effect.Effect<A, E>) {
    return this.queue.withPermit(task);
  }

  private markClean(revision: number, document: SkinDocument) {
    this.clean = revision;
    this.base = document;
    this.set({ dirty: this.store.getSnapshot().revision !== revision });
  }

  /** Start new work. Undo history starts again, so it cannot reach another skin. */
  start(
    document: SkinDocument,
    target: EditTarget,
    options: { readonly sessionId?: string; readonly base?: SkinDocument } = {},
  ) {
    this.begin(document, target, options, undefined);
  }

  private begin(
    document: SkinDocument,
    target: EditTarget,
    options: { readonly sessionId?: string; readonly base?: SkinDocument },
    lock: SessionLock | undefined,
  ) {
    this.cancelAutosave();
    this.generation++;
    this.store.load(document);
    this.base = options.base ?? document;
    // Continued drafts differ from the skin, so they start as unsaved.
    this.clean = options.base ? -1 : this.store.getSnapshot().revision;
    this.set({
      target,
      sessionId: this.claim(options.sessionId ?? this.newId(), lock),
      dirty: this.clean === -1,
      drafts: this.draftsFor(),
    });
  }

  /**
   * List drafts that are not this editor's own work and that no open editor
   * in another tab owns. A newer call replaces a read that is still running.
   */
  loadRecovery(): Effect.Effect<readonly EditSession[]> {
    return this.readRecovery();
  }

  private readonly readRecovery = Effect.fn("EditorSession.loadRecovery")(
    function* (this: EditorSession) {
      const library = this.library;
      if (!library) return [];
      this.recoveryShown = true;
      const previous = this.recoveryRead;
      const cancel = yield* Deferred.make<undefined>();
      this.recoveryRead = cancel;
      if (previous) yield* Deferred.succeed(previous, undefined);
      const result = yield* Effect.all(
        [
          // Cancelling the read interrupts it, which aborts the library call.
          library.run(withLibrary((l) => l.list)),
          this.liveSessions(),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.result, Effect.raceFirst(Deferred.await(cancel)));
      if (!result || (yield* Deferred.isDone(cancel)))
        return this.state.recovery;
      if (Result.isFailure(result)) {
        const cause = result.failure;
        // A failed read, for example a busy disk, says nothing about later
        // writes. Only a library that cannot open stops drafts.
        if (!isLibraryGone(cause)) {
          this.set({ recoveryError: errorMessage(cause) });
          return this.state.recovery;
        }
        this.unavailable = true;
        this.set({
          drafts: { kind: "off", message: errorMessage(cause) },
          recovery: [],
          orphans: [],
          recoveryError: undefined,
        });
        return [];
      }
      const [listing, live] = result.success;
      const recovery = listing.sessions.filter(
        (session) =>
          session.id !== this.state.sessionId && !live.has(session.id),
      );
      const skins = new Set(listing.skins.map((skin) => skin.id));
      const orphans = recovery
        .filter((draft) => draft.skinId && !skins.has(draft.skinId))
        .map((draft) => draft.id);
      this.set({ recovery, orphans, recoveryError: undefined });
      return recovery;
    },
  );

  /**
   * Continue a draft as this editor's own session. The result is `missing`
   * when the draft is gone, for example because another tab continued,
   * saved, or discarded it. It then leaves the recovery list. The result
   * is `superseded` when the editor started other work meanwhile, for
   * example because the user chose Create skin; that work stays open.
   */
  continueDraft(draft: EditSession) {
    return this.continueEffect(draft);
  }

  private readonly continueEffect = Effect.fn("EditorSession.continueDraft")(
    function* (
      this: EditorSession,
      draft: EditSession,
    ): Generator<
      Effect.Effect<
        unknown,
        PromiseRejection | SkinLibraryError | SkinNotFoundError
      >,
      ContinueResult,
      never
    > {
      const library = this.library;
      if (!library) return "missing";
      const generation = this.generation;
      const document = yield* documentOf(draft.png, draft.variant);
      let base: SkinDocument | undefined;
      let owner = draft.skinId;
      if (owner) {
        const skinId = owner;
        const read = yield* library.run(withLibrary((l) => l.get(skinId))).pipe(
          Effect.flatMap((skin) =>
            documentOf(skin.current.png, skin.current.variant),
          ),
          Effect.result,
        );
        if (Result.isSuccess(read)) base = read.success;
        else {
          const cause = rejectionCause(read.failure);
          // A failed read, such as a busy disk, ends this attempt. Without the
          // skin, Discard would keep the draft's pixels as if they were saved.
          if (Schema.is(SkinLibraryError)(cause) && cause.reason !== "damaged")
            return yield* read.failure;
          // The skin was removed or cannot be read. Continue the draft as new
          // work, so saving creates a skin instead of failing.
          owner = undefined;
        }
      }
      if (this.generation !== generation) return "superseded";
      const sessionId = this.newId();
      // Hold the new id before the draft moves to it, so other tabs never
      // offer the moved draft while this editor takes it.
      const lock = this.lock(sessionId);
      const unlock = () => lock?.release();
      const skinId = owner;
      const moved = yield* this.enqueue(
        Effect.gen({ self: this }, function* () {
          // A queued write ran first and the editor moved on.
          if (this.generation !== generation) return false;
          const updatedAt = yield* Clock.currentTimeMillis;
          yield* library.run(
            withLibrary((l) =>
              l.continueSession(draft.id, {
                ...draft,
                id: sessionId,
                skinId,
                baseRevision: skinId ? draft.baseRevision : undefined,
                updatedAt,
              }),
            ),
          );
          return true;
        }),
      ).pipe(Effect.result);
      if (Result.isFailure(moved)) {
        unlock();
        if (!Schema.is(SkinNotFoundError)(moved.failure))
          return yield* moved.failure;
        this.forget(draft.id);
        return "missing";
      }
      if (!moved.success) {
        unlock();
        return "superseded";
      }
      // The draft moved to the new id before the editor changed. Nothing
      // owns that id, so it stays offered for recovery.
      if (this.generation !== generation) {
        unlock();
        this.forget(draft.id);
        return "superseded";
      }
      this.begin(
        document,
        skinId
          ? { skinId, baseRevision: draft.baseRevision, name: draft.name }
          : { name: draft.name },
        { sessionId, base: base ?? document },
        lock,
      );
      this.forget(draft.id);
      // The continued draft is this session's draft.
      this.set({
        drafts:
          this.state.drafts.kind === "off"
            ? this.state.drafts
            : { kind: "saved" },
      });
      return "continued";
    },
  );

  /**
   * Keep a draft as a new skin without opening it, for example when its skin
   * was removed. The draft ends; the editor's own work does not change.
   * The result is undefined when the draft is gone, for example because
   * another tab continued it. It then leaves the recovery list.
   */
  saveDraftAsSkin(draft: EditSession) {
    return this.saveDraftEffect(draft);
  }

  private readonly saveDraftEffect = Effect.fn("EditorSession.saveDraftAsSkin")(
    function* (this: EditorSession, draft: EditSession) {
      const library = this.library;
      if (!library) return undefined;
      const content = yield* prepareSkinContent(draft.png, draft.variant);
      const created = yield* this.enqueue(
        library.run(
          withLibrary((l) =>
            l.createFromSession({
              sessionId: draft.id,
              skin: { name: draft.name, content, source: { kind: "editor" } },
              // Another tab may have continued, saved, or discarded it.
              requireSession: true,
            }),
          ),
        ),
      ).pipe(Effect.result);
      if (
        Result.isFailure(created) &&
        !Schema.is(SkinNotFoundError)(created.failure)
      )
        return yield* created.failure;
      this.forget(draft.id);
      return Result.getOrUndefined(created);
    },
  );

  private forget(id: string) {
    this.set({
      recovery: this.state.recovery.filter((entry) => entry.id !== id),
      orphans: this.state.orphans.filter((entry) => entry !== id),
    });
  }

  /**
   * Delete a recovered draft. It leaves the list only after the delete
   * commits, so a failed delete keeps it offered.
   */
  discardDraft(draft: EditSession) {
    const library = this.library;
    if (!library) return Effect.void;
    return this.enqueue(
      library.run(withLibrary((l) => l.deleteSession(draft.id))),
    ).pipe(
      Effect.andThen(
        Effect.sync(() => {
          this.forget(draft.id);
        }),
      ),
    );
  }

  /** Undo `discardDraft`: write the draft again and offer it again. */
  restoreDraft(draft: EditSession) {
    const library = this.library;
    if (!library) return Effect.void;
    return this.enqueue(
      library.run(withLibrary((l) => l.saveSession(draft))),
    ).pipe(Effect.andThen(this.readRecovery()), Effect.asVoid);
  }

  /**
   * Write this editor's draft before this call returns, for a page that
   * hides or closes. The browser may stop the page after the event, so the
   * PNG is not compressed and the database write starts in this call.
   * Run the returned effect at once; it ends when the write commits.
   */
  flushNow(): Effect.Effect<boolean> {
    return Effect.suspend(() => this.writeNow());
  }

  private writeNow(): Effect.Effect<boolean> {
    this.cancelAutosave();
    const library = this.library;
    // A running save deletes the draft when it commits; let it finish.
    if (this.state.busy) return this.flush();
    if (!this.state.dirty) return Effect.succeed(true);
    if (!library || this.unavailable) return Effect.succeed(false);
    const { sessionId, target } = this.state;
    const document = this.store.document();
    const png = encodePngSync(document.pixels, SKIN_SIZE, SKIN_SIZE);
    if (Result.isFailure(png)) {
      this.set({
        drafts: { kind: "off", message: errorMessage(png.failure.cause) },
      });
      return Effect.succeed(false);
    }
    return this.writeDraft(library, {
      sessionId,
      target,
      variant: document.variant,
      png: png.success,
      write: ++this.writes,
    });
  }

  /**
   * Run one draft write. Everything before the library call runs without
   * waiting, and the library starts its transaction there once it is open,
   * so `flushNow` can start a write during page hide. The result tells
   * whether the draft was written.
   */
  private readonly writeDraft = Effect.fn("EditorSession.writeDraft")(
    function* (
      this: EditorSession,
      library: LibraryClient,
      draft: {
        readonly sessionId: string;
        readonly target: EditTarget;
        readonly variant: SkinVariant;
        readonly png: Uint8Array<ArrayBuffer>;
        readonly write: number;
      },
    ) {
      const written = yield* Deferred.make<boolean>();
      this.started.set(draft.sessionId, { write: draft.write, written });
      this.writing.add(written);
      return yield* this.runDraftWrite(library, draft).pipe(
        Effect.onExit((exit) => {
          this.writing.delete(written);
          return Deferred.done(written, exit);
        }),
      );
    },
  );

  private readonly runDraftWrite = Effect.fn("EditorSession.runDraftWrite")(
    function* (
      this: EditorSession,
      library: LibraryClient,
      draft: {
        readonly sessionId: string;
        readonly target: EditTarget;
        readonly variant: SkinVariant;
        readonly png: Uint8Array<ArrayBuffer>;
      },
    ) {
      const { sessionId, target } = draft;
      const updatedAt = yield* Clock.currentTimeMillis;
      const saved = yield* library
        .run(
          withLibrary((l) =>
            l.saveSession({
              id: sessionId,
              skinId: target.skinId,
              baseRevision: target.baseRevision,
              name: target.name,
              png: pngBlob(draft.png),
              variant: draft.variant,
              updatedAt,
            }),
          ),
        )
        .pipe(Effect.result);
      if (Result.isSuccess(saved)) {
        if (this.state.sessionId === sessionId)
          this.set({ drafts: { kind: "saved" } });
        return true;
      }
      const cause = saved.failure;
      if (isLibraryGone(cause)) this.unavailable = true;
      if (this.state.sessionId === sessionId)
        this.set({ drafts: { kind: "off", message: errorMessage(cause) } });
      return false;
    },
  );

  /**
   * Write this editor's draft after earlier writes and saves. The result is
   * `true` when the work is kept: as a draft, or because nothing changed
   * since the last save. On `false`, `drafts` holds the reason.
   */
  flush(): Effect.Effect<boolean> {
    return Effect.suspend(() => this.writeQueued());
  }

  private writeQueued(): Effect.Effect<boolean> {
    this.cancelAutosave();
    const library = this.library;
    // A failed draft write is tried again with the next change, so drafts
    // come back after the user frees space. Only a library that cannot open
    // stops them.
    if (!this.state.dirty) return Effect.succeed(true);
    if (!library || this.unavailable) return Effect.succeed(false);
    // Capture before queueing: opening another skin can replace the store
    // before this write starts, but the previous work still needs a draft.
    const { sessionId, target } = this.state;
    const document = this.store.document();
    const write = ++this.writes;
    return this.enqueue(
      Effect.gen({ self: this }, function* () {
        // An earlier queued save may already have committed this work.
        if (this.state.sessionId === sessionId && !this.state.dirty)
          return true;
        const png = yield* exportSkinPng(document.pixels).pipe(
          Effect.mapError((cause) => PromiseRejection.make({ cause })),
          Effect.result,
        );
        if (Result.isFailure(png)) {
          if (this.state.sessionId === sessionId)
            this.set({
              drafts: {
                kind: "off",
                message: errorMessage(png.failure.cause),
              },
            });
          return false;
        }
        // A page-hide write of newer work started while this PNG encoded.
        const newer = this.started.get(sessionId);
        if (newer && newer.write > write)
          return yield* Deferred.await(newer.written);
        return yield* this.writeDraft(library, {
          sessionId,
          // A save that ran first gave the same session a new skin or revision.
          target:
            this.state.sessionId === sessionId ? this.state.target : target,
          variant: document.variant,
          png: png.success,
          write,
        });
      }),
    );
  }

  /**
   * Save the work into its skin. If another tab saved the skin first, the
   * result is `changed` unless `replace` is set. Without a library, or with
   * `keep: false`, the result only returns the PNG.
   */
  save(options: { readonly replace?: boolean; readonly keep?: boolean } = {}) {
    return this.finish((content) =>
      Effect.gen({ self: this }, function* () {
        const { target, sessionId } = this.state;
        const library =
          options.keep === false || this.unavailable ? undefined : this.library;
        if (!library) return { content, skin: undefined, name: target.name };
        const { skinId } = target;
        const skin = skinId
          ? yield* library.run(
              withLibrary((l) =>
                l.commitSession({
                  sessionId,
                  skinId,
                  baseRevision: target.baseRevision ?? -1,
                  content,
                  replace: options.replace ?? false,
                }),
              ),
            )
          : yield* library.run(
              withLibrary((l) =>
                l.createFromSession({
                  sessionId,
                  skin: {
                    name: target.name,
                    content,
                    source: { kind: "editor" },
                  },
                }),
              ),
            );
        return { content, skin, name: skin.name };
      }),
    );
  }

  /** Save the work as a new skin. The source skin does not change. */
  saveCopy() {
    return this.finish((content) =>
      Effect.gen({ self: this }, function* () {
        const { target, sessionId } = this.state;
        const name = copyName(target.name, this.options.locale?.());
        const library = this.unavailable ? undefined : this.library;
        if (!library) return { content, skin: undefined, name };
        const skin = yield* library.run(
          withLibrary((l) =>
            l.createFromSession({
              sessionId,
              skin: {
                name,
                content,
                source: { kind: "copy", copiedFrom: target.skinId },
              },
            }),
          ),
        );
        return { content, skin, name: skin.name };
      }),
    );
  }

  /** Drop unsaved work and its draft. The skin does not change. */
  discard(): Effect.Effect<void> {
    return Effect.suspend(() => this.drop());
  }

  private drop() {
    this.cancelAutosave();
    this.generation++;
    const { sessionId } = this.state;
    const library = this.library;
    // Queue the delete first: the old session's lock lasts until it ends.
    const deleted = library
      ? this.startNow(
          this.enqueue(
            library
              .run(withLibrary((l) => l.deleteSession(sessionId)))
              .pipe(
                Effect.catch(() => Effect.logDebug("Session cleanup failed")),
              ),
          ),
        )
      : Effect.void;
    this.store.load(this.base);
    this.markClean(this.store.getSnapshot().revision, this.base);
    this.set({ sessionId: this.claim(this.newId()), drafts: this.draftsFor() });
    return deleted;
  }

  private finish<E>(
    write: (content: SkinContent) => Effect.Effect<
      {
        content: SkinContent;
        skin: StoredSkin | undefined;
        name: string;
      },
      E
    >,
  ): Effect.Effect<SaveResult> {
    return Effect.suspend(() => {
      this.cancelAutosave();
      this.set({ busy: true });
      const revision = this.store.getSnapshot().revision;
      const document = this.store.document();
      return this.enqueue(
        Effect.gen({ self: this }, function* () {
          const png = yield* exportSkinPng(document.pixels).pipe(
            Effect.mapError((cause) => PromiseRejection.make({ cause })),
          );
          const content = yield* prepareSkinContent(
            pngBlob(png),
            document.variant,
          );
          const saved = yield* write(content);
          if (saved.skin)
            this.set({
              target: {
                skinId: saved.skin.id,
                baseRevision: saved.skin.revision,
                name: saved.skin.name,
              },
            });
          else this.set({ target: { ...this.state.target, name: saved.name } });
          // The save ended the draft.
          this.set({ drafts: this.draftsFor() });
          this.markClean(revision, document);
          return {
            kind: "saved" as const,
            file: new File([saved.content.png], skinFileName(saved.name), {
              type: "image/png",
            }),
            name: saved.name,
            variant: document.variant,
            skin: saved.skin,
          };
        }),
      ).pipe(
        Effect.catchCause((failure) =>
          Effect.succeed(
            failure.pipe(Cause.squash, rejectionCause, saveFailure),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.set({ busy: false });
          }),
        ),
      );
    });
  }
}

/** The result of a save that did not complete. */
function saveFailure(cause: unknown): SaveResult {
  if (Schema.is(SkinChangedError)(cause))
    return { kind: "changed", skin: cause.skin };
  if (Schema.is(SkinNotFoundError)(cause)) return { kind: "removed" };
  return { kind: "failed", message: errorMessage(cause) };
}

/** The database did not open, so no later write can work. */
function isLibraryGone(cause: unknown) {
  return (
    Schema.is(SkinLibraryError)(cause) &&
    (cause.reason === "unavailable" || cause.reason === "newer")
  );
}

function pngBlob(png: Uint8Array<ArrayBuffer>) {
  return new Blob([png], { type: "image/png" });
}

/**
 * Open a stored PNG with an explicit model. A failure holds the error of the
 * read or the decoder.
 */
export const documentOf = Effect.fn("EditorSession.documentOf")(function* (
  png: Blob,
  variant: SkinVariant,
) {
  const bytes = yield* abortable(() => png.arrayBuffer());
  const imported = yield* importSkinPng(new Uint8Array(bytes)).pipe(
    Effect.mapError((cause) => PromiseRejection.make({ cause })),
  );
  const document: SkinDocument = { pixels: imported.document.pixels, variant };
  return document;
});
