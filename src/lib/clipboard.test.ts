import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { flash } from "./clipboard";

test("a confirmation shows until its duration passes", () =>
  Effect.runPromise(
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
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an interrupted confirmation leaves the newer state alone", () =>
  Effect.runPromise(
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
    }).pipe(Effect.provide(TestClock.layer())),
  ));
