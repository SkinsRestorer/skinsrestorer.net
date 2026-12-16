import assert from "node:assert/strict";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Latch,
  Result,
  Schema,
} from "effect";
import { assertPending, effectTest, toPromise } from "@/tests/effect-test";
import { TestClock } from "effect/testing";
import type { HttpClient } from "effect/http";
import { fakeFetchLayer, type HttpFetch, never, withFetch } from "@/test/fakes";
import { runHttpEffect, readHttpJson, readHttpText } from "./effect-http";

const url = "https://service.example/result";
const provide = <A, E, R>(
  program: Effect.Effect<A, E, R | HttpClient.HttpClient>,
  fetcher: HttpFetch,
) => program.pipe(withFetch({ fetch: fetcher }));

effectTest(
  "HTTP deadline aborts pending headers without waiting for the transport",
  () =>
    Effect.gen(function* () {
      let signal: AbortSignal | null | undefined;
      const transport: HttpFetch = (_url, init) => {
        signal = init?.signal;
        return never();
      };
      const outcome = yield* provide(
        Effect.gen(function* () {
          const pending = yield* readHttpText(url).pipe(
            Effect.result,
            Effect.forkChild,
          );
          yield* TestClock.adjust(10_000);
          return yield* Fiber.join(pending);
        }),
        transport,
      );
      assert.equal(
        Result.isFailure(outcome) && outcome.failure.reason,
        "timeout",
      );
      assert.equal(signal?.aborted, true);
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "body deadlines cancel and unlock a stalled response",
  () =>
    Effect.gen(function* () {
      let cancelled = 0;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"id":'));
        },
        cancel() {
          cancelled++;
        },
      });
      const result = yield* provide(
        Effect.gen(function* () {
          const pending = yield* readHttpText(url).pipe(
            Effect.result,
            Effect.forkChild,
          );
          yield* TestClock.adjust(10_000);
          return yield* Fiber.join(pending);
        }),
        () => Promise.resolve(new Response(body)),
      );
      assert.equal(
        Result.isFailure(result) && result.failure.reason,
        "timeout",
      );
      assert.equal(cancelled, 1);
      assert.equal(body.locked, false);
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "late responses from a cancelled transport are discarded",
  () =>
    Effect.gen(function* () {
      const response = yield* Deferred.make<Response>();
      const ready = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const cancelled = yield* Latch.make();
      const transport: HttpFetch = () => {
        submit(ready.open);
        return response.pipe(Deferred.await, toPromise);
      };
      const pending = yield* Effect.forkChild(
        provide(readHttpText(url), transport),
      );
      yield* ready.await;
      yield* Fiber.interrupt(pending);
      yield* Deferred.done(
        response,
        Exit.succeed(
          new Response(
            new ReadableStream({
              cancel() {
                submit(cancelled.open);
              },
            }),
          ),
        ),
      );
      yield* cancelled.await;
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "oversized and invalid responses fail with typed errors and release readers",
  () =>
    Effect.gen(function* () {
      let cancelled = 0;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(5));
        },
        cancel() {
          cancelled++;
        },
      });
      const oversized = yield* Effect.flip(
        provide(readHttpText(url, { maxBytes: 4 }), () =>
          Promise.resolve(new Response(body)),
        ),
      );
      assert.deepEqual(
        { reason: oversized.reason, messageKey: oversized.messageKey },
        {
          reason: "response",
          messageKey: "errors.serviceResponseExceedsSizeLimit",
        },
      );
      assert.equal(cancelled, 1);
      assert.equal(body.locked, false);
      const invalid = yield* Effect.flip(
        provide(readHttpJson(url, Schema.Struct({ id: Schema.String })), () =>
          Promise.resolve(Response.json({ id: 1 })),
        ),
      );
      assert.deepEqual(
        { reason: invalid.reason, message: invalid.message },
        {
          reason: "response",
          message: "The service returned an invalid response.",
        },
      );
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "malformed JSON keeps its distinct localized HTTP error",
  () =>
    Effect.gen(function* () {
      const { reason, messageKey, rayId } = yield* Effect.flip(
        provide(readHttpJson(url, Schema.Struct({ id: Schema.String })), () =>
          Promise.resolve(
            new Response("{", {
              headers: { "cf-ray": "0123456789abcdef-FRA" },
            }),
          ),
        ),
      );
      assert.equal(rayId, "0123456789abcdef");
      assert.deepEqual(
        { reason, messageKey },
        {
          reason: "response",
          messageKey: "errors.serviceReturnedInvalidJson",
        },
      );
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "HTTP cancellation waits for response reader cleanup",
  () =>
    Effect.gen(function* () {
      const started = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const closing = yield* Latch.make();
      const closed = yield* Latch.make();
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            submit(started.open);
          },
          cancel() {
            submit(closing.open);
            return toPromise(closed.await);
          },
        },
        { highWaterMark: 0 },
      );
      const respond = () => Promise.resolve(new Response(body));
      const pending = yield* Effect.forkChild(
        provide(readHttpText(url), respond),
      );
      yield* started.await;
      const stopping = yield* pending.pipe(Fiber.interrupt, Effect.forkChild);
      yield* closing.await;
      assertPending(pending);
      yield* closed.open;
      yield* Fiber.join(stopping);
      assert.equal(body.locked, false);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "cancelling a response closes its reader without aborting the transport",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      let transportSignal: AbortSignal | null | undefined;
      const started = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const transport: HttpFetch = (_url, init) => {
        transportSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {
              submit(started.open);
            },
            cancel() {
              events.push("cancel");
            },
          },
          { highWaterMark: 0 },
        );
        return Promise.resolve(new Response(body));
      };
      const pending = yield* Effect.forkChild(
        provide(readHttpText(url), transport),
      );
      yield* started.await;
      yield* Fiber.interrupt(pending);
      assert.deepEqual(events, ["cancel"]);
      assert.equal(transportSignal?.aborted, false);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "cancellation lets a fetch wrapper finish reading its cloned body",
  () =>
    Effect.gen(function* () {
      let transportSignal: AbortSignal | null | undefined;
      let wrapperRead: Promise<string> | undefined;
      const started = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const gate = yield* Latch.make();
      const transport: HttpFetch = (_url, init) => {
        transportSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              submit(started.open);
              return toPromise(
                gate.await.pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      controller.enqueue(new TextEncoder().encode("skin"));
                      controller.close();
                    }),
                  ),
                ),
              );
            },
          },
          { highWaterMark: 0 },
        );
        // Wrappers such as analytics or extensions read a clone of the response.
        const [appBody, wrapperBody] = body.tee();
        wrapperRead = new Response(wrapperBody).text();
        return Promise.resolve(new Response(appBody));
      };
      const pending = yield* Effect.forkChild(
        provide(readHttpText(url), transport),
      );
      yield* started.await;
      const stopping = yield* pending.pipe(Fiber.interrupt, Effect.forkChild);
      // Let the event loop run the interruption before the body continues.
      yield* Effect.sleep(1);
      yield* gate.open;
      yield* Fiber.join(stopping);
      const wrapperText = yield* Effect.promise(
        () => wrapperRead ?? Promise.resolve(undefined),
      );
      assert.equal(wrapperText, "skin");
      assert.equal(transportSignal?.aborted, false);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "an unread cloned body is aborted only after the deadline",
  () =>
    Effect.gen(function* () {
      let transportSignal: AbortSignal | null | undefined;
      let wrapperBody: ReadableStream<Uint8Array> | undefined;
      const started = yield* Latch.make();
      const submit = yield* FiberSet.makeRuntime();
      const transport: HttpFetch = (_url, init) => {
        transportSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  controller.error(init.signal?.reason);
                },
                { once: true },
              );
            },
            pull() {
              submit(started.open);
            },
          },
          { highWaterMark: 0 },
        );
        // A wrapper can keep its branch without ever reading it.
        let appBody: ReadableStream<Uint8Array>;
        [appBody, wrapperBody] = body.tee();
        return Promise.resolve(new Response(appBody));
      };
      yield* Effect.gen(function* () {
        yield* provide(
          Effect.gen(function* () {
            const read = yield* Effect.forkChild(readHttpText(url));
            yield* started.await;
            const stopping = yield* read.pipe(
              Fiber.interrupt,
              Effect.forkChild,
            );
            yield* TestClock.adjust(9999);
            assert.equal(transportSignal?.aborted, false);
            yield* TestClock.adjust(1);
            yield* Fiber.join(stopping);
          }),
          transport,
        );
        assert.equal(transportSignal?.aborted, true);
      }).pipe(
        Effect.ensuring(
          // Release the unread clone. The test ignores a failed cancel.
          Effect.tryPromise({
            try: () => wrapperBody?.cancel() ?? Promise.resolve(),
            catch: () => "cancel failed",
          }).pipe(
            Effect.catch(() => Effect.logDebug("Effect http.test failed")),
          ),
        ),
      );
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "non-JSON error pages report the HTTP status",
  () =>
    Effect.gen(function* () {
      const { reason, status, messageKey, message } = yield* Effect.flip(
        provide(readHttpJson(url, Schema.Struct({ id: Schema.String })), () =>
          Promise.resolve(
            new Response("<html>Bad gateway</html>", {
              status: 502,
              headers: { "content-type": "text/html" },
            }),
          ),
        ),
      );
      assert.deepEqual(
        { reason, status, messageKey, message },
        {
          reason: "response",
          status: 502,
          messageKey: "errors.serviceStatus",
          message: "The service answered with status 502.",
        },
      );
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "long request deadlines apply to the request only",
  () =>
    Effect.gen(function* () {
      const outcome = yield* provide(
        Effect.gen(function* () {
          const pending = yield* readHttpText(url, { timeoutMs: 90_000 }).pipe(
            Effect.result,
            Effect.forkChild,
          );
          yield* TestClock.adjust(89_999);
          assertPending(pending);
          yield* TestClock.adjust(1);
          return yield* Fiber.join(pending);
        }),
        never,
      );
      assert.equal(
        Result.isFailure(outcome) && outcome.failure.reason,
        "timeout",
      );
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "requests carry no trace headers that would need a CORS preflight",
  () =>
    Effect.gen(function* () {
      let headers: Headers | undefined;
      yield* provide(readHttpText(url), (_url, init) => {
        headers = new Headers(init?.headers);
        return Promise.resolve(new Response("ok"));
      });
      assert.deepEqual([...(headers?.keys() ?? [])], []);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "an already cancelled HTTP read preserves its caller's reason and skips the request",
  () =>
    Effect.gen(function* () {
      const reason = { navigation: "replaced" };
      let started = false;
      const pending = runHttpEffect(
        Effect.sync(() => {
          started = true;
        }),
        AbortSignal.abort(reason),
      );
      yield* Effect.promise(() =>
        assert.rejects(pending, (error) => error === reason),
      );
      assert.equal(started, false);
    }),
);

effectTest(
  "an in-flight abort preserves a non-error reason and waits for cleanup",
  () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const started = yield* Latch.make();
      const reason = { navigation: "left page" };
      let cleaned = false;
      const pending = runHttpEffect(
        started.open.pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Effect.yieldNow.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  cleaned = true;
                }),
              ),
            ),
          ),
        ),
        controller.signal,
      );
      yield* started.await;
      controller.abort(reason);
      yield* Effect.promise(() =>
        assert.rejects(pending, (error) => error === reason),
      );
      assert.equal(cleaned, true);
    });
  },
);
