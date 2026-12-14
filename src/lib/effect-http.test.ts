import assert from "node:assert/strict";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { Effect, Fiber, Result, Schema } from "effect";
import { effectTest } from "@/tests/effect-test";
import { TestClock } from "effect/testing";
import type { HttpClient } from "effect/http";
import { type HttpFetch, provideFetch } from "@/test/fakes";
import { readHttpJson, readHttpText } from "./effect-http";

const url = "https://service.example/result";
const provide = <A, E, R>(
  program: Effect.Effect<A, E, R | HttpClient.HttpClient>,
  fetcher: HttpFetch,
) => program.pipe(provideFetch({ fetch: fetcher }));

effectTest(
  "HTTP deadline aborts pending headers without waiting for the transport",
  () =>
    Effect.gen(function* () {
      let signal: AbortSignal | null | undefined;
      const transport: HttpFetch = (_url, init) => {
        signal = init?.signal;
        return new Promise(() => {});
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
      ).pipe(Effect.provide(TestClock.layer()));
      assert.equal(
        Result.isFailure(outcome) && outcome.failure.reason,
        "timeout",
      );
      assert.equal(signal?.aborted, true);
    }),
);

effectTest("body deadlines cancel and unlock a stalled response", () =>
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
    ).pipe(Effect.provide(TestClock.layer()));
    assert.equal(Result.isFailure(result) && result.failure.reason, "timeout");
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
  }),
);

effectTest("late responses from a cancelled transport are discarded", () =>
  Effect.gen(function* () {
    let finish!: (response: Response) => void;
    let started!: () => void;
    let closed!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cancelled = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const transport: HttpFetch = () => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const pending = yield* Effect.forkChild(
      provide(readHttpText(url), transport),
    );
    yield* Effect.promise(() => ready);
    yield* Fiber.interrupt(pending);
    finish(
      new Response(
        new ReadableStream({
          cancel() {
            closed();
          },
        }),
      ),
    );
    yield* Effect.promise(() => cancelled);
  }),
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
);

effectTest("malformed JSON keeps its distinct localized HTTP error", () =>
  Effect.gen(function* () {
    const { reason, messageKey } = yield* Effect.flip(
      provide(readHttpJson(url, Schema.Struct({ id: Schema.String })), () =>
        Promise.resolve(new Response("{")),
      ),
    );
    assert.deepEqual(
      { reason, messageKey },
      {
        reason: "response",
        messageKey: "errors.serviceReturnedInvalidJson",
      },
    );
  }),
);

effectTest("HTTP cancellation waits for response reader cleanup", () =>
  Effect.gen(function* () {
    let start!: () => void;
    let cancelling!: () => void;
    let close!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const closing = new Promise<void>((resolve) => {
      cancelling = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          start();
        },
        cancel() {
          cancelling();
          return closed;
        },
      },
      { highWaterMark: 0 },
    );
    const respond = () => Promise.resolve(new Response(body));
    const pending = yield* Effect.forkChild(
      provide(readHttpText(url), respond),
    );
    yield* Effect.promise(() => started);
    const stopping = yield* pending.pipe(Fiber.interrupt, Effect.forkChild);
    yield* Effect.promise(() => closing);
    assert.equal(pending.pollUnsafe(), undefined);
    close();
    yield* Fiber.join(stopping);
    assert.equal(body.locked, false);
  }),
);

effectTest(
  "cancelling a response closes its reader without aborting the transport",
  () =>
    Effect.gen(function* () {
      const events: string[] = [];
      let transportSignal: AbortSignal | null | undefined;
      let reading!: () => void;
      const started = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const transport: HttpFetch = (_url, init) => {
        transportSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {
              reading();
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
      yield* Effect.promise(() => started);
      yield* Fiber.interrupt(pending);
      assert.deepEqual(events, ["cancel"]);
      assert.equal(transportSignal?.aborted, false);
    }),
);

effectTest(
  "cancellation lets a fetch wrapper finish reading its cloned body",
  () =>
    Effect.gen(function* () {
      let transportSignal: AbortSignal | null | undefined;
      let wrapperRead: Promise<string> | undefined;
      let reading!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const transport: HttpFetch = (_url, init) => {
        transportSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              reading();
              await gate;
              controller.enqueue(new TextEncoder().encode("skin"));
              controller.close();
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
      yield* Effect.promise(() => started);
      const stopping = yield* pending.pipe(Fiber.interrupt, Effect.forkChild);
      yield* Effect.promise(() => yieldToEventLoop());
      release();
      yield* Fiber.join(stopping);
      const wrapperText = yield* Effect.promise(
        () => wrapperRead ?? Promise.resolve(undefined),
      );
      assert.equal(wrapperText, "skin");
      assert.equal(transportSignal?.aborted, false);
    }),
);

effectTest("an unread cloned body is aborted only after the deadline", () =>
  Effect.gen(function* () {
    let transportSignal: AbortSignal | null | undefined;
    let wrapperBody: ReadableStream<Uint8Array> | undefined;
    let reading!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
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
            reading();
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
          yield* Effect.promise(() => started);
          const stopping = yield* read.pipe(Fiber.interrupt, Effect.forkChild);
          yield* TestClock.adjust(9999);
          assert.equal(transportSignal?.aborted, false);
          yield* TestClock.adjust(1);
          yield* Fiber.join(stopping);
        }),
        transport,
      ).pipe(Effect.provide(TestClock.layer()));
      assert.equal(transportSignal?.aborted, true);
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          await wrapperBody?.cancel().catch(() => {});
        }),
      ),
    );
  }),
);

effectTest("non-JSON error pages report the HTTP status", () =>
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
);

effectTest("long request deadlines apply to the request only", () =>
  Effect.gen(function* () {
    const outcome = yield* provide(
      Effect.gen(function* () {
        const pending = yield* readHttpText(url, { timeoutMs: 90_000 }).pipe(
          Effect.result,
          Effect.forkChild,
        );
        yield* TestClock.adjust(89_999);
        assert.equal(pending.pollUnsafe(), undefined);
        yield* TestClock.adjust(1);
        return yield* Fiber.join(pending);
      }),
      () => new Promise(() => {}),
    ).pipe(Effect.provide(TestClock.layer()));
    assert.equal(
      Result.isFailure(outcome) && outcome.failure.reason,
      "timeout",
    );
  }),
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
);
