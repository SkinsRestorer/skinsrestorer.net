import { Effect, Result } from "effect";
import { effectTest } from "@/tests/effect-test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePng } from "./png";
import { checkSkin } from "./skin-check";
import {
  changedRect,
  convertLegacySkin,
  createTemplate,
  detectVariantFromPixels,
  exportSkinPng,
  importSkinPng,
  pixelOffset,
} from "./skin-document";
import { classicOnlyArmPixels, regionAt } from "./skin-regions";

/** Convert a legacy skin that the test expects to have the right size. */
function converted(legacy: Uint8ClampedArray) {
  const result = convertLegacySkin(legacy);
  assert.ok(Result.isSuccess(result), "Rejected legacy skin");
  return result.success;
}

function legacyFixture() {
  const pixels = new Uint8ClampedArray(64 * 32 * 4);
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 64; x++)
      pixels.set([x * 4, y * 8, 99, 255], (y * 64 + x) * 4);
  return pixels;
}

test("legacy skins copy the right limbs to the left limbs, mirrored per face", () => {
  const legacy = legacyFixture();
  // A see-through pixel keeps the hat, so the top half stays the same.
  legacy[pixelOffset(60, 20) + 3] = 0;
  const pixels = converted(legacy);
  assert.deepEqual(pixels.subarray(0, legacy.length), legacy);
  const at = (x: number, y: number) =>
    Array.from(pixels.subarray(pixelOffset(x, y), pixelOffset(x, y) + 4));
  const legacyAt = (x: number, y: number) =>
    Array.from(legacy.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4));
  // Right leg front (4..7, 20..31) mirrors into left leg front (20..23, 52..63).
  assert.deepEqual(at(20, 52), legacyAt(7, 20));
  assert.deepEqual(at(23, 63), legacyAt(4, 31));
  // Right leg outside (0..3) becomes the left leg outside (24..27).
  assert.deepEqual(at(24, 52), legacyAt(3, 20));
  // Right arm front (44..47, 20..31) mirrors into left arm front (36..39, 52..63).
  assert.deepEqual(at(36, 52), legacyAt(47, 20));
  // Every base pixel of both left limbs is filled; outer areas stay empty.
  for (let y = 48; y < 64; y++)
    for (let x = 16; x < 48; x++) {
      const region = regionAt("classic", x, y);
      if (region?.layer === "base")
        assert.equal(pixels[pixelOffset(x, y) + 3], 255, `${x},${y}`);
    }
  assert.equal(pixels[pixelOffset(4, 40) + 3], 0);
});

test("an opaque legacy hat is cleared, as Java Edition does", () => {
  const legacy = legacyFixture();
  const pixels = converted(legacy);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 64; x++) {
      const at = pixelOffset(x, y);
      // Only the alpha changes; the head stays opaque.
      assert.equal(pixels[at + 3], x < 32 ? 255 : 0, `${x},${y}`);
      assert.deepEqual(
        Array.from(pixels.subarray(at, at + 3)),
        Array.from(legacy.subarray(at, at + 3)),
      );
    }
  // The body and arm rows below the hat stay opaque.
  assert.equal(pixels[pixelOffset(44, 20) + 3], 255);
});

test("a legacy hat with one see-through pixel keeps every hat pixel", () => {
  const legacy = legacyFixture();
  legacy[pixelOffset(60, 30) + 3] = 127;
  const pixels = converted(legacy);
  for (let y = 0; y < 16; y++)
    for (let x = 32; x < 64; x++)
      assert.equal(pixels[pixelOffset(x, y) + 3], 255, `${x},${y}`);
});

effectTest(
  "a 64×32 PNG opens as a converted 64×64 skin and exports as 64×64",
  () =>
    Effect.gen(function* () {
      const imported = yield* encodePng(legacyFixture(), 64, 32).pipe(
        Effect.flatMap(importSkinPng),
      );
      assert.equal(imported.legacy, true);
      assert.equal(imported.document.pixels.length, 64 * 64 * 4);
      assert.equal(imported.document.variant, "classic");
      const reopened = yield* exportSkinPng(imported.document.pixels).pipe(
        Effect.flatMap(importSkinPng),
      );
      assert.equal(reopened.legacy, false);
      assert.deepEqual(reopened.document.pixels, imported.document.pixels);
    }),
);

effectTest("imports keep every pixel, also see-through base pixels", () =>
  Effect.gen(function* () {
    const pixels = createTemplate("classic").pixels;
    pixels.set([1, 2, 3, 0], pixelOffset(10, 10));
    pixels.set([9, 8, 7, 128], pixelOffset(40, 10));
    const imported = yield* encodePng(pixels, 64, 64).pipe(
      Effect.flatMap(importSkinPng),
    );
    assert.deepEqual(imported.document.pixels, pixels);
  }),
);

effectTest("other image sizes are rejected with a reason", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      encodePng(new Uint8ClampedArray(128 * 128 * 4), 128, 128).pipe(
        Effect.flatMap(importSkinPng),
      ),
    );
    assert.match(String(error), /128×128.*Resize HD skins/u);
    const error2 = yield* Effect.flip(
      importSkinPng(new Uint8Array(6 * 1024 * 1024)),
    );
    assert.match(String(error2), /5 MB/u);
  }),
);

effectTest("import detection and the skin check agree on the model", () =>
  Effect.gen(function* () {
    // A slim skin with one faint outer pixel in the fourth arm column.
    const { pixels } = createTemplate("slim");
    const outer = classicOnlyArmPixels.find(
      (index) =>
        regionAt("classic", index % 64, Math.floor(index / 64))?.layer ===
        "outer",
    );
    assert.ok(outer !== undefined);
    pixels[outer * 4 + 3] = 1;
    const imported = yield* exportSkinPng(pixels).pipe(
      Effect.flatMap(importSkinPng),
    );
    assert.equal(imported.document.variant, "classic");
    const ids = new Set(
      checkSkin(pixels, imported.document.variant).map((i) => i.id),
    );
    assert.ok(!ids.has("possible-classic") && !ids.has("possible-slim"));
    // With the column empty again, the skin imports as slim and stays quiet.
    pixels[outer * 4 + 3] = 0;
    assert.equal(detectVariantFromPixels(pixels), "slim");
    assert.deepEqual(checkSkin(pixels, "slim"), []);
  }),
);

test("templates are valid skins of the chosen model with an empty outer layer", () => {
  for (const variant of ["classic", "slim"] as const) {
    const { pixels } = createTemplate(variant);
    assert.equal(detectVariantFromPixels(pixels), variant);
    assert.deepEqual(checkSkin(pixels, variant), []);
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++)
        if (regionAt(variant, x, y)?.layer === "outer")
          assert.equal(pixels[pixelOffset(x, y) + 3], 0);
  }
});

test("the changed rectangle covers every changed pixel and nothing else", () => {
  const before = createTemplate("classic").pixels;
  const after = before.slice();
  assert.equal(changedRect(before, after), undefined);
  after[pixelOffset(10, 12) + 3] = 7;
  after[pixelOffset(13, 9)] = 1;
  assert.deepEqual(changedRect(before, after), {
    x: 10,
    y: 9,
    width: 4,
    height: 4,
  });
});

test("only 64×32 skins convert to the 64×64 layout", () => {
  const result = convertLegacySkin(new Uint8ClampedArray(64 * 64 * 4));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.messageKey, "errors.legacyDimensions");
});
