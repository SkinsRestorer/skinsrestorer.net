import assert from "node:assert/strict";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { flash } from "./clipboard";
import { effectTest } from "@/tests/effect-test";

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
