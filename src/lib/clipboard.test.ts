import { failedRequest } from "@/test/fakes";
import assert from "node:assert/strict";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { flash, writePendingText } from "./clipboard";
import { readTestBody, effectTest, toPromise } from "@/tests/effect-test";

effectTest(
  "a confirmation shows until its duration passes",
  () =>
    Effect.gen(function* () {
      const states: boolean[] = [];
      const fiber = yield* Effect.forkChild(
        flash((visible) => {
          states.push(visible);
        }, "2 seconds"),
      );
      yield* Effect.yieldNow;
      assert.deepEqual(states, [true]);
      yield* TestClock.adjust(1999);
      assert.deepEqual(states, [true]);
      yield* TestClock.adjust(1);
      yield* Fiber.join(fiber);
      assert.deepEqual(states, [true, false]);
    }),
  { testServices: true },
);

effectTest(
  "an interrupted confirmation leaves the newer state alone",
  () =>
    Effect.gen(function* () {
      const states: boolean[] = [];
      const fiber = yield* Effect.forkChild(
        flash((visible) => {
          states.push(visible);
        }, "2 seconds"),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      yield* TestClock.adjust(5000);
      assert.deepEqual(states, [true]);
    }),
  { testServices: true },
);

effectTest(
  "clipboard write starts before the download and gets a text Blob",
  () =>
    Effect.gen(function* () {
      const order: string[] = [];
      yield* writePendingText(
        Effect.sync(() => {
          order.push("load");
          return "# Help";
        }),
        (pending) => {
          order.push("write");
          return toPromise(
            Effect.gen(function* () {
              const blob = yield* Effect.promise(() => pending);
              assert.equal(blob.type.split(";")[0], "text/plain");
              const text = yield* readTestBody(() => blob.text());
              assert.equal(text, "# Help");
              order.push("copied");
            }),
          );
        },
        () => assert.fail("Unexpected fallback"),
      );
      assert.deepEqual(order, ["write", "load", "copied"]);
    }),
);

effectTest("a rejected clipboard write reuses the downloaded text", () =>
  Effect.gen(function* () {
    let loads = 0;
    const copies: string[] = [];
    yield* writePendingText(
      Effect.sync(() => {
        loads++;
        return "guide";
      }),
      () => failedRequest(new Error("Blob writes unavailable")),
      (text) =>
        Effect.sync(() => {
          copies.push(text);
        }),
    );
    assert.equal(loads, 1);
    assert.deepEqual(copies, ["guide"]);
  }),
);

effectTest("a rejected write cannot mask a download failure", () =>
  Effect.gen(function* () {
    const failure = "offline" as const;
    const result = yield* writePendingText(
      Effect.fail(failure),
      () => failedRequest(new Error("denied")),
      () => assert.fail("No content to copy"),
    ).pipe(Effect.flip);
    assert.equal(result, failure);
  }),
);
