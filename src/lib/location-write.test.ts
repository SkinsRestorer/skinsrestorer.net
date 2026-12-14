import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";
import type { Job, LatestTask } from "./latest-effect";
import { LocationWrite } from "./location-write";

/** A task whose pauses end only when the test moves its clock forward. */
function manualTask() {
  const runtime = Atom.runtime(TestClock.layer());
  const atom = Atom.keepAlive(runtime.fn((job: Job<never>) => job));
  const registry = AtomRegistry.make();
  const task: LatestTask<never> = {
    run: (job) => {
      registry.set(atom, job);
    },
    cancel: () => {
      registry.set(atom, Atom.Reset);
    },
  };
  const advance = async (ms: number) => {
    const services = registry.get(runtime);
    assert.ok(AsyncResult.isSuccess(services));
    await Effect.runPromise(
      TestClock.adjust(ms).pipe(Effect.provideContext(services.value)),
    );
  };
  return { task, advance };
}

function setup() {
  const clock = manualTask();
  const location = { key: "a" };
  const writes: (string | undefined)[] = [];
  const write = new LocationWrite<string | undefined>(
    () => location.key,
    (value) => {
      writes.push(value);
    },
    20,
    clock.task,
  );
  return { advance: clock.advance, location, writes, write };
}

test("typing writes the URL once, after the pause, with the latest text", async () => {
  const { advance, writes, write } = setup();
  write.schedule("r");
  await advance(15);
  write.schedule("re");
  await advance(15);
  write.schedule("red");
  // Each keystroke restarts the pause.
  await advance(19);
  assert.deepEqual(writes, []);
  await advance(1);
  assert.deepEqual(writes, ["red"]);
  await advance(100);
  assert.deepEqual(writes, ["red"]);
});

test("a waiting write is dropped when the history entry changes", async () => {
  const { advance, location, writes, write } = setup();
  write.schedule("red");
  // Back, Forward, or a link moved to another entry before the pause ended.
  location.key = "b";
  await advance(20);
  assert.deepEqual(writes, []);
  // Typing on the new entry writes to it.
  write.schedule("blue");
  await advance(20);
  assert.deepEqual(writes, ["blue"]);
});

test("cancel drops the waiting write and flush writes it at once", async () => {
  const { advance, writes, write } = setup();
  write.schedule("red");
  write.cancel();
  await advance(20);
  assert.deepEqual(writes, []);
  write.schedule(undefined);
  write.flush();
  assert.deepEqual(writes, [undefined]);
  // The flushed write does not run again when its pause ends.
  await advance(20);
  assert.deepEqual(writes, [undefined]);
});

test("flush does not write to an entry the user has left", () => {
  const { location, writes, write } = setup();
  write.schedule("red");
  location.key = "b";
  write.flush();
  assert.deepEqual(writes, []);
});
