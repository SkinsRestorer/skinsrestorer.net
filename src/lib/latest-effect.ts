import { Deferred, Effect, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { appRuntime, type AppServices } from "./atom-runtime";

/**
 * A rejected Promise. `cause` is the rejection reason, unchanged, so callers
 * translate the Promise API's own error.
 */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class PromiseRejection extends Schema.TaggedError<
  PromiseRejection,
  { readonly brand: unique symbol }
>()("PromiseRejection", { cause: Schema.Unknown }) {}

/**
 * A Promise read as an Effect. Interrupting the Effect aborts the signal, and
 * a rejection fails with `PromiseRejection`.
 */
export function abortable<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({
    try: work,
    catch: (cause) => PromiseRejection.make({ cause }),
  });
}

/** An effect that handles its own failures and may use the page's services. */
export type Job<R = AppServices> = Effect.Effect<void, never, R>;

/** Runs one job at a time for its owner. */
export interface LatestTask<R = AppServices> {
  readonly run: (job: Job<R>) => void;
  readonly cancel: () => void;
}

/**
 * One job at a time for a store outside React. A new job or `cancel`
 * interrupts the running one. The atom runs on `appRuntime` in the owner's
 * own registry, so it is released with the owner.
 */
export class LatestEffect {
  private readonly registry = AtomRegistry.make();
  private readonly atom = Atom.keepAlive(appRuntime.fn((job: Job) => job));

  /** Start `job`. The Promise settles when the job ends or is interrupted. */
  run(job: Job): Promise<void> {
    const done = Deferred.makeUnsafe<undefined>();
    this.registry.set(
      this.atom,
      job.pipe(Effect.ensuring(Deferred.succeed(done, undefined))),
    );
    return done.pipe(Deferred.await, Effect.runPromise);
  }

  cancel() {
    this.registry.set(this.atom, Atom.Reset);
  }
}

/**
 * Jobs that run side by side for a store outside React. Each one finishes
 * even when its owner starts another or stops waiting.
 */
export class BackgroundEffects {
  private readonly registry = AtomRegistry.make();
  private readonly atom = Atom.keepAlive(
    appRuntime.fn((job: Job) => job, { concurrent: true }),
  );

  run(job: Job) {
    this.registry.set(this.atom, job);
  }
}
