import { Clock, DateTime, type Effect, ManagedRuntime } from "effect";
import { SecureRandom } from "effect/crypto";

// Browser constructors and synchronous history and IndexedDB callbacks need
// their IDs and coordination primitives before returning control to the host.
const runtime = ManagedRuntime.make(SecureRandom.layerWebCrypto);
const sessionId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

export function runBrowserSync<A>(program: Effect.Effect<A>) {
  return runtime.runSync(program);
}

export const newBrowserId = () => runtime.runSync(sessionId);
export const browserNow = () => runtime.runSync(DateTime.now);
export const browserMillis = () => runtime.runSync(Clock.currentTimeMillis);

/** Web Locks retains a lock until the callback's promise settles. */
export function holdBrowserLock(released: Effect.Effect<void>) {
  return runtime.runPromise(released);
}
