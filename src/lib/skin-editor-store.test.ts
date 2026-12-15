import assert from "node:assert/strict";
import { test } from "node:test";
import { createTemplate } from "./skin-document";
import { SkinEditorStore } from "./skin-editor-store";
import { HISTORY_LIMIT } from "./skin-history";
import {
  allPartsVisible,
  defaultBrush,
  SHADE_STEPS,
  shadeColor,
  type PaintSettings,
  readPixel,
  type Rgba,
} from "./skin-paint";
import { mirrorPixel, SKIN_SIZE } from "./skin-regions";
import { Number } from "effect";

const red = [200, 10, 10, 120] as const;

function setup(variant: "classic" | "slim" = "classic") {
  const store = new SkinEditorStore();
  store.load(createTemplate(variant));
  return store;
}

function settings(overrides: Partial<PaintSettings> = {}): PaintSettings {
  return {
    layer: "base",
    color: red,
    visibility: allPartsVisible(),
    ...defaultBrush,
    ...overrides,
  };
}

const pixel = (store: SkinEditorStore, x: number, y: number): Rgba =>
  readPixel(store.pixels, x, y);

test("a fast stroke paints every pixel between samples and is one undo step", () => {
  const store = setup();
  const before = store.pixels.slice();
  store.beginStroke("pencil", settings(), 8, 8);
  store.strokeTo(15, 15); // one jump across the head front
  store.strokeTo(15, 8);
  store.endStroke();
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(pixel(store, 8 + i, 8 + i), [200, 10, 10, 255]);
    assert.deepEqual(pixel(store, 15, 8 + i), [200, 10, 10, 255]);
  }
  assert.equal(store.getSnapshot().canUndo, true);
  assert.equal(store.undo(), true);
  assert.deepEqual(store.pixels, before);
  assert.equal(store.getSnapshot().canUndo, false);
  store.redo();
  assert.deepEqual(pixel(store, 12, 12), [200, 10, 10, 255]);
});

test("the settled snapshot changes when a stroke starts and ends, not on each move", () => {
  const store = setup();
  const idle = store.getSettledSnapshot();
  assert.equal(idle, store.getSnapshot());
  store.beginStroke("pencil", settings(), 8, 8);
  const started = store.getSettledSnapshot();
  assert.notEqual(started, idle);
  assert.equal(started.painting, true);
  store.strokeTo(12, 8);
  store.strokeTo(12, 12);
  assert.ok(store.getSnapshot().revision > started.revision);
  assert.equal(store.getSettledSnapshot(), started);
  store.endStroke();
  const ended = store.getSettledSnapshot();
  assert.equal(ended, store.getSnapshot());
  assert.equal(ended.painting, false);
  assert.equal(ended.revision, store.getSnapshot().revision);
  assert.equal(ended.canUndo, true);
});

test("base strokes are opaque; outer strokes keep alpha; the eraser only clears the outer layer", () => {
  const store = setup();
  store.beginStroke("pencil", settings({ layer: "outer" }), 40, 8);
  store.endStroke();
  assert.deepEqual(pixel(store, 40, 8), [...red]);
  assert.equal(store.beginStroke("eraser", settings(), 10, 10), false);
  assert.equal(pixel(store, 10, 10)[3], 255);
  store.beginStroke("eraser", settings({ layer: "outer" }), 40, 8);
  store.endStroke();
  assert.deepEqual(pixel(store, 40, 8), [0, 0, 0, 0]);
});

test("strokes stay on the active layer, visible parts, and used pixels", () => {
  const store = setup();
  const before = store.pixels.slice();
  // An outer layer pixel while painting base, then an unused corner.
  store.beginStroke("pencil", settings(), 40, 10);
  store.endStroke();
  store.beginStroke("pencil", settings(), 0, 0);
  store.strokeTo(1, 1);
  store.endStroke();
  const hidden = allPartsVisible();
  hidden.head.base = false;
  store.beginStroke("pencil", settings({ visibility: hidden }), 10, 10);
  store.endStroke();
  assert.deepEqual(store.pixels, before);
  assert.equal(store.getSnapshot().canUndo, false);
  // A line that crosses an unused area paints only the used pixels on it.
  store.beginStroke("pencil", settings(), 0, 15);
  store.strokeTo(0, 0);
  store.endStroke();
  assert.deepEqual(pixel(store, 0, 8), [200, 10, 10, 255]);
  assert.equal(pixel(store, 0, 7)[3], 0);
});

test("surface lock keeps a 3D stroke on the face where it started", () => {
  const store = setup();
  store.beginStroke("pencil", settings(), 9, 9, { surfaceLock: true });
  store.strokeTo(20, 9); // head left side: skipped
  store.strokeTo(12, 9);
  store.endStroke();
  assert.deepEqual(pixel(store, 12, 9), [200, 10, 10, 255]);
  assert.notDeepEqual(pixel(store, 20, 9), [200, 10, 10, 255]);
  // A sample on another face lifts the stroke: no line joins both sides.
  assert.notDeepEqual(pixel(store, 10, 9), [200, 10, 10, 255]);
  assert.notDeepEqual(pixel(store, 11, 9), [200, 10, 10, 255]);
});

test("a lifted 3D stroke resumes without a line across the gap", () => {
  const store = setup();
  store.beginStroke("pencil", settings(), 8, 8, { surfaceLock: true });
  store.liftStroke(); // the pointer left the model
  store.strokeTo(15, 15);
  store.strokeTo(15, 14);
  store.endStroke();
  assert.deepEqual(pixel(store, 8, 8), [200, 10, 10, 255]);
  assert.deepEqual(pixel(store, 15, 15), [200, 10, 10, 255]);
  assert.deepEqual(pixel(store, 15, 14), [200, 10, 10, 255]);
  for (let i = 1; i < 7; i++)
    assert.notDeepEqual(pixel(store, 8 + i, 8 + i), [200, 10, 10, 255]);
  // A Shift line continues from the last painted pixel.
  assert.equal(store.lineTo("pencil", settings(), 12, 14), true);
  assert.deepEqual(pixel(store, 13, 14), [200, 10, 10, 255]);
  // The stroke and the line are one undo step each.
  store.undo();
  store.undo();
  assert.notDeepEqual(pixel(store, 8, 8), [200, 10, 10, 255]);
  assert.equal(store.getSnapshot().canUndo, false);
});

test("fill replaces the connected color and stops at the face edge", () => {
  const store = setup();
  // The head front and right side share the skin color at their border.
  const outside = pixel(store, 7, 12);
  assert.deepEqual(pixel(store, 8, 12), outside);
  assert.equal(store.fill(settings(), 8, 12), true);
  assert.deepEqual(pixel(store, 8, 12), [200, 10, 10, 255]);
  assert.deepEqual(pixel(store, 7, 12), outside);
  // Eyes are a different color and stay.
  assert.notDeepEqual(pixel(store, 10, 12), [200, 10, 10, 255]);
  store.undo();
  assert.deepEqual(pixel(store, 8, 12), outside);
});

test("model changes are undoable and history drops the oldest step at the limit", () => {
  const store = setup();
  store.setVariant("slim");
  assert.equal(store.getSnapshot().variant, "slim");
  store.undo();
  assert.equal(store.getSnapshot().variant, "classic");
  for (let i = 0; i <= HISTORY_LIMIT; i++) {
    store.beginStroke("pencil", settings({ color: [i, 0, 0, 255] }), 9, 9);
    store.endStroke();
  }
  let undone = 0;
  while (store.undo()) undone++;
  assert.equal(undone, HISTORY_LIMIT);
  assert.deepEqual(pixel(store, 9, 9), [0, 0, 0, 255]);
});

test("a new edit after undo clears redo", () => {
  const store = setup();
  store.beginStroke("pencil", settings(), 9, 9);
  store.endStroke();
  store.undo();
  assert.equal(store.getSnapshot().canRedo, true);
  store.beginStroke("pencil", settings({ color: [1, 2, 3, 255] }), 12, 12);
  store.endStroke();
  assert.equal(store.getSnapshot().canRedo, false);
  assert.equal(store.redo(), false);
  assert.deepEqual(pixel(store, 12, 12), [1, 2, 3, 255]);
  assert.notDeepEqual(pixel(store, 9, 9), [200, 10, 10, 255]);
});

test("undo and redo of a model change restore the model", () => {
  const store = setup("classic");
  const before = store.pixels.slice();
  store.setVariant("slim");
  assert.equal(store.undo(), true);
  assert.equal(store.getSnapshot().variant, "classic");
  assert.equal(store.redo(), true);
  assert.equal(store.getSnapshot().variant, "slim");
  // Only the model changes; the pixels stay.
  assert.deepEqual(store.pixels, before);
});

test("a cancelled stroke restores its pixels and leaves no undo step", () => {
  const store = setup();
  const before = store.pixels.slice();
  store.beginStroke("pencil", settings(), 9, 9);
  store.strokeTo(12, 9);
  store.cancelStroke();
  assert.deepEqual(store.pixels, before);
  assert.equal(store.getSnapshot().canUndo, false);
});

test("opening another skin is one undo step that restores pixels and model", () => {
  const store = setup("classic");
  const before = store.pixels.slice();
  store.replace(createTemplate("slim"));
  assert.equal(store.getSnapshot().variant, "slim");
  assert.notDeepEqual(store.pixels, before);
  store.undo();
  assert.equal(store.getSnapshot().variant, "classic");
  assert.deepEqual(store.pixels, before);
});

test("opening an identical skin adds no undo step", () => {
  const store = setup("classic");
  store.replace(createTemplate("classic"));
  assert.equal(store.getSnapshot().canUndo, false);
  // A model change alone is still one undo step.
  store.replace({ ...store.document(), variant: "slim" });
  assert.equal(store.getSnapshot().canUndo, true);
  assert.equal(store.undo(), true);
  assert.equal(store.getSnapshot().variant, "classic");
});

const changedPixels = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
  const changed: number[] = [];
  for (let i = 0; i < SKIN_SIZE * SKIN_SIZE; i++)
    if ([0, 1, 2, 3].some((c) => a[i * 4 + c] !== b[i * 4 + c]))
      changed.push(i);
  return changed;
};

test("size 1 without mirror paints exactly the pixels on the line", () => {
  const store = setup();
  const before = store.pixels.slice();
  store.beginStroke("pencil", settings(), 9, 9);
  store.strokeTo(13, 9);
  store.endStroke();
  assert.deepEqual(
    changedPixels(before, store.pixels),
    [9, 10, 11, 12, 13].map((x) => 9 * SKIN_SIZE + x),
  );
});

test("a fast large-brush stroke leaves no gaps and is one undo step", () => {
  const store = setup();
  const before = store.pixels.slice();
  // Body front is 20..27 × 20..31. One jump down the middle with size 3.
  store.beginStroke("pencil", settings({ size: 3 }), 23, 21);
  store.strokeTo(23, 30);
  store.endStroke();
  for (let y = 20; y <= 31; y++)
    for (const x of [22, 23, 24])
      assert.deepEqual(pixel(store, x, y), [200, 10, 10, 255], `${x},${y}`);
  assert.deepEqual(
    pixel(store, 21, 25),
    Array.from(before.subarray((25 * 64 + 21) * 4, (25 * 64 + 21) * 4 + 4)),
  );
  store.undo();
  assert.deepEqual(store.pixels, before);
  assert.equal(store.getSnapshot().canUndo, false);
  store.redo();
  assert.deepEqual(pixel(store, 23, 31), [200, 10, 10, 255]);
});

test("mirror painting writes both sides in one undo step and keeps the shape", () => {
  for (const variant of ["classic", "slim"] as const) {
    const store = setup(variant);
    const before = store.pixels.slice();
    // A size 2 stroke down the right arm front, base layer.
    store.beginStroke("pencil", settings({ size: 2, mirror: true }), 45, 20);
    store.strokeTo(45, 25);
    store.endStroke();
    const changed = changedPixels(before, store.pixels);
    const set = new Set(changed);
    for (const index of changed) {
      const m = mirrorPixel(variant, index % 64, Math.floor(index / 64));
      assert.ok(m != null, "Missing mirrorPixel result");
      assert.ok(set.has(m.y * 64 + m.x), `${variant} ${index}`);
    }
    assert.ok(changed.some((i) => i % 64 < 40 && Math.floor(i / 64) >= 52));
    assert.equal(store.undo(), true);
    assert.deepEqual(store.pixels, before);
    assert.equal(store.getSnapshot().canUndo, false);
  }
});

test("mirror painting never touches a hidden counterpart or the 3D lock's other faces", () => {
  const store = setup();
  const before = store.pixels.slice();
  const hidden = allPartsVisible();
  hidden.leftLeg.base = false;
  store.beginStroke(
    "pencil",
    settings({ size: 8, mirror: true, visibility: hidden }),
    5,
    25,
    { surfaceLock: true },
  );
  store.strokeTo(7, 30);
  store.endStroke();
  const changed = changedPixels(before, store.pixels);
  assert.ok(changed.length > 0);
  // Right leg front only (4..7 × 20..31); no left leg, no other face.
  for (const index of changed) {
    const x = index % 64;
    const y = Math.floor(index / 64);
    assert.ok(
      Number.between(x, { minimum: 4, maximum: 7 }) &&
        Number.between(y, { minimum: 20, maximum: 31 }),
      `${x},${y}`,
    );
  }
});

test("mirror fill fills the reflected shape and skips hidden parts", () => {
  const store = setup();
  const before = store.pixels.slice();
  assert.equal(store.fill(settings({ mirror: true }), 44, 25), true);
  const changed = new Set(changedPixels(before, store.pixels));
  for (const index of changed) {
    const m = mirrorPixel("classic", index % 64, Math.floor(index / 64));
    assert.ok(m != null, "Missing mirrorPixel result");
    assert.ok(changed.has(m.y * 64 + m.x));
  }
  store.undo();
  assert.deepEqual(store.pixels, before);
  const hidden = allPartsVisible();
  hidden.leftArm.base = false;
  store.fill(settings({ mirror: true, visibility: hidden }), 44, 25);
  for (const index of changedPixels(before, store.pixels))
    assert.ok(Math.floor(index / 64) < 48, `left arm changed at ${index}`);
});

test("shade changes each pixel once per stroke, also where the mirror overlaps", () => {
  const store = setup();
  const before = store.pixels.slice();
  const shade = settings({ size: 3, mirror: true, shade: "darken" });
  // A slow back-and-forth drag across the head front center.
  store.beginStroke("shade", shade, 11, 12);
  for (const x of [12, 11, 12, 11, 12]) store.strokeTo(x, 12);
  store.endStroke();
  const changed = changedPixels(before, store.pixels);
  assert.ok(changed.length > 0);
  for (const index of changed) {
    const at = index * 4;
    const old = readPixel(
      before,
      index % SKIN_SIZE,
      Math.floor(index / SKIN_SIZE),
    );
    assert.deepEqual(
      Array.from(store.pixels.subarray(at, at + 4)),
      shadeColor(old, "darken"),
    );
  }
  // One undo step, then a new stroke can shade again.
  store.undo();
  assert.deepEqual(store.pixels, before);
  store.redo();
  const once = pixel(store, 11, 12);
  store.beginStroke("shade", shade, 11, 12);
  store.endStroke();
  assert.deepEqual(pixel(store, 11, 12), shadeColor(once, "darken"));
});

test("shade keeps alpha, skips clear pixels, and works on the base layer", () => {
  const store = setup();
  // A half-clear and a clear outer pixel on the head top (40..47 × 0..7).
  store.beginStroke(
    "pencil",
    settings({ layer: "outer", color: [100, 150, 200, 90] }),
    41,
    2,
  );
  store.endStroke();
  const clear = pixel(store, 42, 2);
  assert.equal(clear[3], 0);
  store.beginStroke(
    "shade",
    settings({ layer: "outer", size: 3, shade: "lighten" }),
    42,
    2,
  );
  store.endStroke();
  assert.deepEqual(pixel(store, 42, 2), clear);
  assert.equal(pixel(store, 41, 2)[3], 90);
  assert.ok(pixel(store, 41, 2)[2] > 200);
  // Base pixels stay opaque.
  store.beginStroke("shade", settings({ shade: "lighten" }), 9, 9);
  store.endStroke();
  assert.equal(pixel(store, 9, 9)[3], 255);
});

test("a cancelled mirrored shade stroke restores both sides", () => {
  const store = setup();
  const before = store.pixels.slice();
  store.beginStroke("shade", settings({ size: 4, mirror: true }), 44, 25);
  store.strokeTo(46, 28);
  assert.notDeepEqual(store.pixels, before);
  store.cancelStroke();
  assert.deepEqual(store.pixels, before);
  assert.equal(store.getSnapshot().canUndo, false);
});

test("strong shade with mirror overlap changes each pixel once per stroke", () => {
  const store = setup();
  const strong = settings({
    shade: "darken",
    shadeStrength: "strong",
    mirror: true,
    size: 8,
  });
  const before = pixel(store, 12, 12);
  // The head front mirrors onto itself, so the square and its mirror overlap.
  store.beginStroke("shade", strong, 12, 12, { surfaceLock: true });
  store.strokeTo(11, 12);
  store.strokeTo(12, 12);
  store.endStroke();
  const expected = shadeColor(before, "darken", SHADE_STEPS.strong);
  assert.ok(expected, "Missing shadeColor result");
  assert.deepEqual(pixel(store, 12, 12), [...expected]);
  assert.deepEqual(pixel(store, 11, 12), pixel(store, 12, 12));
  // A soft stroke darkens less than a strong one.
  const soft = setup();
  soft.beginStroke("shade", { ...strong, shadeStrength: "soft" }, 12, 12);
  soft.endStroke();
  assert.ok(pixel(soft, 12, 12)[0] > pixel(store, 12, 12)[0]);
});

test("Shift lines continue the last stroke on the same face as one undo step", () => {
  const store = setup();
  const brush = settings({ size: 1 });
  store.beginStroke("pencil", brush, 8, 8);
  store.endStroke();
  const afterDot = store.pixels.slice();
  assert.equal(store.lineTo("pencil", brush, 15, 15), true);
  for (let i = 0; i <= 7; i++)
    assert.deepEqual(pixel(store, 8 + i, 8 + i), [200, 10, 10, 255]);
  store.undo();
  assert.deepEqual(store.pixels, afterDot);
  store.undo();
  assert.equal(store.getSnapshot().canUndo, false);
});

test("a line never jumps to another face, tool, layer, or document", () => {
  const store = setup();
  const brush = settings();
  const dot = (tool: "pencil" | "shade" = "pencil", s = brush) => {
    store.beginStroke(tool, s, 9, 9);
    store.endStroke();
  };
  dot();
  // The head right side is another UV island.
  assert.equal(store.lineTo("pencil", brush, 2, 10), false);
  assert.equal(
    store.lineTo("eraser", settings({ layer: "outer" }), 12, 12),
    false,
  );
  assert.equal(store.lineTo("shade", brush, 12, 12), false);
  assert.equal(
    store.lineTo("pencil", settings({ layer: "outer" }), 44, 12),
    false,
  );
  // Size, mirror, and color changes keep the anchor and use the new values.
  assert.equal(
    store.lineTo("pencil", settings({ size: 2, mirror: true }), 12, 9),
    true,
  );
  for (const reset of [
    () => store.undo(),
    () => {
      store.resetLineAnchor();
    },
    () => {
      store.setVariant("slim");
    },
    () => {
      store.load(createTemplate("classic"));
    },
    () => store.fill(brush, 20, 20),
    () => {
      store.beginStroke("pencil", brush, 9, 9);
      store.cancelStroke();
    },
  ]) {
    dot();
    reset();
    assert.equal(store.lineTo("pencil", brush, 12, 9), false);
  }
  // The anchor moves to the end of each line.
  dot();
  assert.equal(store.lineTo("pencil", brush, 12, 9), true);
  assert.equal(store.lineTo("pencil", brush, 12, 14), true);
  assert.deepEqual(pixel(store, 12, 12), [200, 10, 10, 255]);
});

test("a shaded line changes each pixel once, also at the anchor", () => {
  const store = setup();
  const shade = settings({ shadeStrength: "strong" });
  const original = pixel(store, 10, 10);
  store.beginStroke("shade", shade, 9, 10);
  store.endStroke();
  store.lineTo("shade", shade, 12, 10);
  const expected = shadeColor(original, "darken", SHADE_STEPS.strong);
  assert.ok(expected, "Missing shadeColor result");
  assert.deepEqual(pixel(store, 10, 10), [...expected]);
});

test("a stroke that starts on an unchanged pixel still paints, ends, and anchors a line", () => {
  const store = setup();
  const brush = settings({ size: 1 });
  store.beginStroke("pencil", brush, 8, 8);
  store.endStroke();
  const revision = store.getSnapshot().revision;
  // The pixel already has the pencil color, so the first sample changes nothing.
  assert.equal(store.beginStroke("pencil", brush, 8, 8), true);
  assert.equal(store.getSnapshot().revision, revision);
  assert.equal(store.getSnapshot().painting, true);
  assert.equal(store.getSettledSnapshot().painting, true);
  assert.equal(store.strokeTo(11, 8), true);
  store.endStroke();
  assert.equal(store.getSnapshot().painting, false);
  for (let x = 9; x <= 11; x++)
    assert.deepEqual(pixel(store, x, 8), [200, 10, 10, 255]);
  assert.equal(store.lineTo("pencil", brush, 11, 12), true);
  assert.deepEqual(pixel(store, 11, 12), [200, 10, 10, 255]);
});

test("an eraser stroke that starts on a clear pixel erases the rest of the drag", () => {
  const store = setup();
  const outer = settings({ layer: "outer", size: 1 });
  store.beginStroke("pencil", outer, 41, 8);
  store.strokeTo(44, 8);
  store.endStroke();
  store.beginStroke("eraser", outer, 40, 8);
  store.endStroke();
  assert.equal(pixel(store, 40, 8)[3], 0);
  assert.equal(store.beginStroke("eraser", outer, 40, 8), true);
  assert.equal(store.getSnapshot().painting, true);
  store.strokeTo(44, 8);
  store.endStroke();
  for (let x = 40; x <= 44; x++) assert.equal(pixel(store, x, 8)[3], 0);
  assert.equal(store.lineTo("eraser", outer, 44, 12), true);
});

test("each vertex of a shaded polyline is shaded once", () => {
  const store = setup();
  const shade = settings({ size: 1 });
  const original = pixel(store, 10, 10);
  const once = shadeColor(original, "darken");
  assert.ok(once != null, "Missing shadeColor result");
  store.beginStroke("shade", shade, 10, 10);
  store.endStroke();
  assert.deepEqual(pixel(store, 10, 10), once);
  assert.equal(store.lineTo("shade", shade, 13, 10), true);
  assert.deepEqual(pixel(store, 10, 10), once);
  const vertex = pixel(store, 13, 10);
  assert.equal(store.lineTo("shade", shade, 13, 13), true);
  assert.deepEqual(pixel(store, 13, 10), vertex);
});

test("ending a stroke reports whether it changed a pixel", () => {
  const store = setup();
  const brush = settings({ size: 1 });
  assert.equal(store.endStroke(), false);
  store.beginStroke("pencil", brush, 8, 8);
  assert.equal(store.endStroke(), true);
  // The same color on the same pixel changes nothing and adds no undo step.
  store.beginStroke("pencil", brush, 8, 8);
  assert.equal(store.endStroke(), false);
  // An unused pixel has nothing to paint.
  store.beginStroke("pencil", brush, 0, 0);
  assert.equal(store.endStroke(), false);
  store.undo();
  assert.equal(store.getSnapshot().canUndo, false);
});

test("a 2D stroke that leaves the texture and comes back follows the pointer", () => {
  const store = setup();
  const brush = settings({ size: 1 });
  // From the head front out past the top edge and back in further right.
  store.beginStroke("pencil", brush, 9, 9);
  store.strokeTo(9, -3);
  store.strokeTo(14, -3);
  store.strokeTo(14, 9);
  store.endStroke();
  for (let y = 8; y <= 9; y++) {
    assert.deepEqual(pixel(store, 9, y), [200, 10, 10, 255]);
    assert.deepEqual(pixel(store, 14, y), [200, 10, 10, 255]);
  }
  // No pixel between the two columns changed.
  for (let x = 10; x <= 13; x++)
    for (let y = 8; y <= 15; y++)
      assert.notDeepEqual(pixel(store, x, y), [200, 10, 10, 255]);
});

test("a stroke that ends off the texture anchors its line at its last sample on a face", () => {
  const store = setup();
  const brush = settings({ size: 1 });
  store.beginStroke("pencil", brush, 9, 9);
  store.strokeTo(9, 12);
  store.strokeTo(9, -5); // up and off the texture
  store.endStroke();
  assert.equal(store.lineTo("pencil", brush, 12, 12), true);
  for (let x = 10; x <= 12; x++)
    assert.deepEqual(pixel(store, x, 12), [200, 10, 10, 255]);
});
