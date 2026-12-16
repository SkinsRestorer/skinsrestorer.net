/**
 * Fakes shared by unit tests. Only test files import this module, so it never
 * reaches the app bundle.
 */
import { IDBFactory } from "fake-indexeddb";
import { fetchClientLayer, waitForAbort } from "@/lib/effect-http";
import type { KeyValueStorage } from "@/lib/skin-draft";
import { Context, Effect, Layer, Record as Rec } from "effect";
import { toPromise } from "@/tests/effect-test";

/** Return a failed Effect through a Promise-only test double. */
export const failedRequest = (error: Error) => toPromise(Effect.fail(error));

/** A request or step that never settles. */
export const never = () => toPromise(Effect.never);

/**
 * A request that stays pending until `signal` aborts, then rejects with the
 * abort reason, as `fetch` does. `onAbort` runs first.
 */
export const untilAborted = (
  signal: AbortSignal | null | undefined,
  onAbort?: () => void,
) => {
  if (!signal) return never();
  return toPromise(
    waitForAbort(signal).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          onAbort?.();
        }),
      ),
    ),
  );
};

/**
 * Wait `millis` of real time, so pending timers and promise callbacks run.
 * Bun runs `setTimeout(fn, 0)` after 1 ms, so `sleep(1)` waits for the next
 * timer turn. `Effect.sleep(0)` only yields to other fibers.
 */
export const sleep = (millis: number) => toPromise(Effect.sleep(millis));

/** Web storage kept in a map, which tests can read and change directly. */
export function memoryStorage(
  initial: Record<string, string> = {},
): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Rec.toEntries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** Revoke access without discarding data that other handles can still read. */
export function revoked<T extends object>(resource: T): T {
  const handle = Proxy.revocable(resource, {});
  handle.revoke();
  return handle.proxy;
}

export const blockedStorage: KeyValueStorage = revoked(memoryStorage());
export const blockedIndexedDb = revoked(new IDBFactory());

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

/**
 * Replace `globalThis.fetch` with `respond` and record each request. Call
 * `restore` when the test ends, for example in `afterEach` or `finally`.
 */
export function mockFetch(
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push({ url, init });
      return toPromise(
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.andThen(
            Effect.promise(() => Promise.resolve(respond(url, init))),
          ),
        ),
      );
    },
    { preconnect: original.preconnect },
  );
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** `mockFetch` for the rest of the test's scope. The scope restores `fetch`. */
export const scopedMockFetch = (
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => mockFetch(respond)),
    (network) =>
      Effect.sync(() => {
        network.restore();
      }),
  );

/** The fetch call signature that `FetchHttpClient` uses. */
export type HttpFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Swaps the transport of the test `HttpClient` and returns the previous one. */
class FakeFetch extends Context.Service<
  FakeFetch,
  { readonly swap: (fetch: HttpFetch) => Effect.Effect<HttpFetch> }
>()("skinsrestorer.net/test/fakes/FakeFetch") {}

const noFetch: HttpFetch = () =>
  failedRequest(new Error("Wrap the program in withFetch to send requests."));

/**
 * The app's `HttpClient` over a fake transport. Pass it as the `layer` option
 * of `effectTest`, then choose the transport of each program with `withFetch`.
 */
export const fakeFetchLayer = Layer.unwrap(
  Effect.sync(() => {
    let current = noFetch;
    const transport = Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        current(input, init),
      { preconnect: globalThis.fetch.preconnect },
    );
    return Layer.merge(
      fetchClientLayer(transport),
      Layer.succeed(FakeFetch, {
        swap: (fetch) =>
          Effect.sync(() => {
            const previous = current;
            current = fetch;
            return previous;
          }),
      }),
    );
  }),
);

/**
 * Send the requests of `program` through `fetch`, so a test sees the URL and
 * fetch options of each request. The previous transport returns when the
 * program ends. Tests that use it need `fakeFetchLayer`.
 */
export function withFetch({ fetch }: { readonly fetch: HttpFetch }) {
  return <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fakeFetch = yield* FakeFetch;
      return yield* Effect.acquireUseRelease(
        fakeFetch.swap(fetch),
        () => program,
        (previous) => fakeFetch.swap(previous),
      );
    });
}
