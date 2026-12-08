import { Deferred, Effect, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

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

/**
 * Runs the job it is set to and interrupts the previous one. Each job
 * publishes its own result, so an interrupted job publishes none.
 */
export const latestEffectAtom = () =>
  Atom.fn((job: Effect.Effect<void>) => job);

/**
 * One job at a time for a store outside React. A new job or `cancel`
 * interrupts the running one. The atom lives in the owner's own registry, so
 * it is released with the owner.
 */
export class LatestEffect {
  private readonly registry = AtomRegistry.make();
  private readonly atom = Atom.keepAlive(latestEffectAtom());

  /** Start `job`. The Promise settles when the job ends or is interrupted. */
  run(job: Effect.Effect<void>): Promise<void> {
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
