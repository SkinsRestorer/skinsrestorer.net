/**
 * Fakes shared by unit tests. Only test files import this module, so it never
 * reaches the app bundle.
 */
import { fetchClientLayer } from "@/lib/effect-http";
import type { KeyValueStorage } from "@/lib/skin-draft";
import { Effect, Record as Rec } from "effect";
import { toPromise } from "@/tests/effect-test";

/** A request or step that never settles. */
export const never = () => toPromise(Effect.never);

/**
 * A request that stays pending until `signal` aborts, then rejects with the
 * abort reason, as `fetch` does. `onAbort` runs first.
 */
export const untilAborted = (
  signal: AbortSignal | null | undefined,
  onAbort?: () => void,
) =>
  toPromise(
    Effect.callback<never>((resume) => {
      signal?.addEventListener(
        "abort",
        () => {
          onAbort?.();
          // The promise rejects with the reason itself, as fetch does.
          resume(Effect.die(signal.reason));
        },
        { once: true },
      );
    }),
  );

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

function blocked(): never {
  throw new DOMException("The operation is insecure.", "SecurityError");
}

/** Web storage that the browser blocks, as in some private windows. */
export const blockedStorage: KeyValueStorage = {
  getItem: blocked,
  setItem: blocked,
  removeItem: blocked,
};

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
      return Promise.resolve().then(() => respond(url, init));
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

/** The fetch call signature that `FetchHttpClient` uses. */
export type HttpFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Provide the app's `HttpClient` with `fetch` as its transport, so a test sees
 * the URL and fetch options of each request.
 */
export function provideFetch({ fetch }: { readonly fetch: HttpFetch }) {
  const layer = fetchClientLayer(
    Object.assign(fetch, { preconnect: globalThis.fetch.preconnect }),
  );
  return <A, E, R>(program: Effect.Effect<A, E, R>) =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Tests swap the fake fetch per program, sometimes several times in one test, so the layer cannot come from the test entry point.
    Effect.provide(program, layer);
}
