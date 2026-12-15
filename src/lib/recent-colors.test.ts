import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addRecentColor,
  readRecentColors,
  RECENT_COLORS_KEY,
  shownRecentColors,
  writeRecentColors,
} from "./recent-colors";
import type { Rgba } from "./skin-paint";
import { blockedStorage, memoryStorage, revoked } from "@/test/fakes";
import { toJson } from "@/test/json";

const memory = (initial?: string) =>
  memoryStorage(initial === undefined ? {} : { [RECENT_COLORS_KEY]: initial });

const colors = (count: number) =>
  Array.from({ length: count }, (_, i): Rgba => [i, 2 * i, 3 * i, 255 - i]);

test("recent colors keep order, alpha, and no duplicates, up to eight", () => {
  let list: Rgba[] = [];
  for (const color of colors(10)) list = addRecentColor(list, color);
  assert.equal(list.length, 8);
  assert.deepEqual(list[0], [9, 18, 27, 246]);
  list = addRecentColor(list, [5, 10, 15, 250]);
  assert.deepEqual(list[0], [5, 10, 15, 250]);
  assert.equal(list.length, 8);
  assert.equal(list.filter((c) => c[0] === 5).length, 1);
  // The same RGB at another opacity is another color.
  list = addRecentColor(list, [5, 10, 15, 100]);
  assert.deepEqual(list.slice(0, 2), [
    [5, 10, 15, 100],
    [5, 10, 15, 250],
  ]);
});

test("stored colors survive a reload and are validated", () => {
  const storage = memory();
  assert.deepEqual(readRecentColors(storage), { status: "none" });
  assert.equal(writeRecentColors(storage, colors(3)), true);
  assert.deepEqual(readRecentColors(storage), {
    status: "found",
    colors: colors(3),
  });
  for (const bad of [
    "{",
    "null",
    "[]",
    toJson({ version: 1, colors: [[1, 2, 3]] }),
    toJson({ version: 1, colors: [[1, 2, 3, 256]] }),
    toJson({ version: 1, colors: [[1, 2, 3, 1.5]] }),
    toJson({ colors: [[1, 2, 3, 4]] }),
  ])
    assert.deepEqual(readRecentColors(memory(bad)), { status: "corrupt" }, bad);
  assert.deepEqual(
    readRecentColors(memory(toJson({ version: 2, colors: "new" }))),
    { status: "newer" },
  );
  // Too many entries or duplicates from an edited value are trimmed.
  const edited = memory(
    toJson({
      version: 1,
      colors: [...colors(10), [0, 0, 0, 255]],
    }),
  );
  const read = readRecentColors(edited);
  assert.equal(read.status, "found");
  assert.equal(read.colors.length, 8);
  assert.deepEqual(read.colors, colors(8));
});

test("lost storage access fails quietly and preserves the last saved colors", () => {
  assert.deepEqual(readRecentColors(blockedStorage), { status: "unavailable" });
  assert.deepEqual(readRecentColors(undefined), { status: "unavailable" });
  assert.equal(writeRecentColors(blockedStorage, colors(1)), false);
  assert.equal(writeRecentColors(undefined, colors(1)), false);

  const full = memory();
  assert.equal(writeRecentColors(full, colors(2)), true);
  full.setItem = revoked(full.setItem);
  assert.equal(writeRecentColors(full, colors(1)), false);
  assert.deepEqual(shownRecentColors(readRecentColors(full)), colors(2));
});

test("cleared storage clears the shown colors; unreadable storage keeps them", () => {
  const storage = memory();
  writeRecentColors(storage, colors(2));
  assert.deepEqual(shownRecentColors(readRecentColors(storage)), colors(2));
  storage.removeItem(RECENT_COLORS_KEY);
  assert.deepEqual(shownRecentColors(readRecentColors(storage)), []);
  assert.equal(shownRecentColors(readRecentColors(memory("{"))), undefined);
  assert.equal(
    shownRecentColors(readRecentColors(memory('{"version":99}'))),
    undefined,
  );
  assert.equal(shownRecentColors(readRecentColors(blockedStorage)), undefined);
});
