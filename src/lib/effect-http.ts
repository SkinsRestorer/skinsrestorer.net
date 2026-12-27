import { type MessageKey, messageFields } from "./messages/index.ts";
import { messageKeySchema, messageValuesSchema } from "./messages/schema.ts";
import { Effect, Exit, Layer, ManagedRuntime, Schema, Scope } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class HttpError extends Schema.TaggedError<
  HttpError,
  { readonly brand: unique symbol }
>()("HttpError", {
  rayId: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u)),
  ),
  reason: Schema.Literals(["transport", "response", "timeout"]),
  message: Schema.String,
  /** The HTTP status of a response that could not be used. */
  status: Schema.optional(Schema.Finite),
  retryAfterSeconds: Schema.optional(Schema.Finite),
  messageKey: Schema.optional(messageKeySchema),
  messageValues: Schema.optional(messageValuesSchema),
  cause: Schema.optional(Schema.Unknown),
}) {}

const DEFAULT_TIMEOUT_MS = 10_000;

const transportError = (cause?: unknown) =>
  HttpError.make({
    reason: "transport",
    ...messageFields("errors.serviceCouldNotReached"),
    cause,
  });

export interface HttpReadOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Own the complete response, including its body after cancellation. A string
 * is a GET request. Fetch options such as
 * `credentials` go through `FetchHttpClient.RequestInit`.
 */
export const readHttpBytes = Effect.fn("Http.readBytes")(function* (
  input: string | HttpClientRequest.HttpClientRequest,
  options: HttpReadOptions = {},
) {
  const request =
    typeof input === "string" ? HttpClientRequest.get(input) : input;
  const http = yield* HttpClient.HttpClient;
  const client = HttpClient.withScope(http);
  // Closing this scope aborts the transport. Cleanup closes it only when the
  // response cannot be released another way, so it is otherwise left open.
  const transport = yield* Scope.make();
  const abort = Scope.close(transport, Exit.void);
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => ({
      response: undefined as Response | undefined,
      reader: undefined as ReadableStreamDefaultReader<Uint8Array> | undefined,
    })),
    (owner) =>
      Effect.gen(function* () {
        const sent = yield* client
          .execute(request)
          .pipe(Scope.provide(transport), Effect.mapError(transportError));
        // Body cleanup below needs the Web response of the fetch client.
        const response = yield* HttpClientResponse.toWeb(sent).pipe(
          Effect.fromOption(() => transportError()),
        );
        owner.response = response;
        const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
          response.body?.getReader();
        owner.reader = reader;
        let size = 0;
        const parts: Uint8Array[] = [];
        if (reader)
          while (true) {
            const part = yield* Effect.tryPromise({
              try: () => reader.read(),
              catch: (cause) =>
                HttpError.make({
                  reason: "transport",
                  ...messageFields("errors.serviceResponseCouldNotRead"),
                  cause,
                }),
            });
            if (part.done) break;
            size += part.value.byteLength;
            if (size > (options.maxBytes ?? 2 * 1024 * 1024))
              return yield* HttpError.make({
                reason: "response",
                ...messageFields("errors.serviceResponseExceedsSizeLimit"),
              });
            parts.push(part.value);
          }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        // The Ray ID links this response to Workers Logs. Drop the location suffix.
        const ray = response.headers
          .get("cf-ray")
          ?.match(/^([a-f0-9]{16})(?:-[A-Z]{3})?$/u)?.[1];
        // The proxy normalizes Retry-After to whole seconds. Ignore malformed
        // values and values outside the range of a browser timer.
        const retryAfter = response.headers.get("retry-after");
        const delay =
          retryAfter && /^\d+$/u.test(retryAfter) ? Number(retryAfter) : 0;
        return {
          ...(delay > 0 && delay <= 2_147_483 && { retryAfterSeconds: delay }),
          ...(ray && { rayId: ray }),
          ok: response.ok,
          status: response.status,
          contentType: response.headers.get("content-type"),
          bytes,
        };
      }).pipe(
        Effect.timeoutOrElse({
          duration: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              HttpError.make({
                reason: "timeout",
                ...messageFields("errors.serviceRequestTimedOut"),
              }),
            ),
        }),
      ),
    (owner) =>
      Effect.gen(function* () {
        // Close pending body reads normally before anything can error the stream.
        let cancellation: Promise<void> | undefined;
        if (owner.reader) {
          cancellation = owner.reader.cancel();
          owner.reader.releaseLock();
        } else cancellation = owner.response?.body?.cancel();
        if (!cancellation) {
          // Without a response, only an abort stops the request.
          yield* abort;
          return;
        }
        // A fetch wrapper can read its own clone of this response, and our
        // branch's cancellation then waits for that read. An abort would reject
        // the wrapper's read with our reason, which reaches error tracking as
        // an unhandled AbortError. Abort only when the clone holds the transport
        // open past the deadline, so cleanup cannot hang on an unread clone.
        const pending = cancellation;
        const settled = Effect.tryPromise({
          try: () => pending,
          catch: transportError,
        }).pipe(Effect.catch(() => Effect.logDebug("HTTP cleanup failed")));
        yield* settled.pipe(
          Effect.timeoutOrElse({
            // A long request deadline must not hold up cleanup as long.
            duration: Math.min(
              options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              DEFAULT_TIMEOUT_MS,
            ),
            orElse: () => abort.pipe(Effect.andThen(settled)),
          }),
        );
      }),
  );
});

export function readHttpText(
  input: string | HttpClientRequest.HttpClientRequest,
  options: HttpReadOptions = {},
) {
  return readHttpBytes(input, options).pipe(
    Effect.map((response) => ({
      ok: response.ok,
      status: response.status,
      ...(response.rayId && { rayId: response.rayId }),
      ...(response.retryAfterSeconds && {
        retryAfterSeconds: response.retryAfterSeconds,
      }),
      text: new TextDecoder().decode(response.bytes),
    })),
    Effect.withSpan("Http.readText"),
  );
}

export function readHttpJson<A>(
  input: string | HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  options?: HttpReadOptions,
) {
  return Effect.gen(function* () {
    const response = yield* readHttpText(input, options);
    // Error pages from proxies are often HTML, so report their status instead.
    const failure = (key: MessageKey, cause: unknown) =>
      HttpError.make({
        reason: "response",
        status: response.status,
        ...(response.rayId && { rayId: response.rayId }),
        ...(response.retryAfterSeconds && {
          retryAfterSeconds: response.retryAfterSeconds,
        }),
        ...(response.ok
          ? messageFields(key)
          : messageFields("errors.serviceStatus", { status: response.status })),
        cause,
      });
    const value: unknown = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(response.text).pipe(
      Effect.mapError((cause) =>
        failure("errors.serviceReturnedInvalidJson", cause),
      ),
    );
    const data = yield* Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError((cause) =>
        failure("errors.serviceReturnedInvalidResponse", cause),
      ),
    );
    return {
      ok: response.ok,
      status: response.status,
      data,
      ...(response.retryAfterSeconds && {
        retryAfterSeconds: response.retryAfterSeconds,
      }),
    };
  });
}

/** Cancel the body of a response that arrives after its request aborted. */
const releaseLateResponse = (pending: Promise<Response>) =>
  Effect.tryPromise({ try: () => pending, catch: transportError }).pipe(
    Effect.flatMap(({ body }) =>
      body
        ? Effect.tryPromise({ try: () => body.cancel(), catch: transportError })
        : Effect.void,
    ),
    Effect.catch(() => Effect.logDebug("HTTP cleanup failed")),
  );

/**
 * A fetch client over `transport`. It sends no trace headers, because extra
 * headers make cross-origin browser requests need a CORS preflight.
 */
export function fetchClientLayer(transport: typeof fetch) {
  // A wrapper can ignore the abort signal and resolve after cancellation.
  // Nobody reads that response, so release its body.
  const owned = (...args: Parameters<typeof fetch>) => {
    const pending = transport(...args);
    args[1]?.signal?.addEventListener(
      "abort",
      () => {
        // The abort event is a browser callback, outside any fiber.
        void runHttpEffect(releaseLateResponse(pending));
      },
      { once: true },
    );
    return pending;
  };
  return FetchHttpClient.layer.pipe(
    Layer.provide([
      Layer.succeed(HttpClient.TracerPropagationEnabled, false),
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(owned, { preconnect: transport.preconnect }),
      ),
    ]),
  );
}

/**
 * The fetch client for every runtime. `FetchHttpClient` keeps the first
 * `fetch` it sees, so this looks it up on each request instead. Wrappers that
 * analytics install later then apply.
 */
export const httpClientLayer = fetchClientLayer(
  Object.assign(
    // oxlint-disable-next-line effecttsgo/global-fetch -- FetchHttpClient.Fetch needs a transport; this wrapper reads the global fetch per request so analytics wrappers installed later apply.
    (...args: Parameters<typeof fetch>) => fetch(...args),
    { preconnect: fetch.preconnect },
  ),
);

/** One runtime for every HTTP read that leaves Effect through a Promise. */
const httpRuntime = ManagedRuntime.make(httpClientLayer);

// The DOM accepts any abort reason. Omitted reasons become an AbortError.
type AbortReason = object | string | number | boolean | symbol | bigint | null;

/** Fail when the caller aborts, preserving the original exception or value. */
export const waitForAbort = (signal: AbortSignal) =>
  Effect.callback<never, AbortReason>((resume) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      resume(
        Effect.fail(
          reason === undefined
            ? new DOMException("Aborted", "AbortError")
            : reason,
        ),
      );
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", abort);
    });
  });

/**
 * Promise interop belongs to framework, browser, and command entry points.
 * An aborted read rejects with the signal's original reason after cleanup.
 */
export function runHttpEffect<A, E>(
  program: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
): Promise<A> {
  if (!signal) return httpRuntime.runPromise(program);
  const aborted = waitForAbort(signal);
  // Wait for the losing fiber's finalizers before returning the original abort reason.
  return httpRuntime.runPromise(
    signal.aborted ? aborted : Effect.raceFirst(aborted, program),
  );
}
