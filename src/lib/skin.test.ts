import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Fiber, Result } from "effect";
import { effectTest } from "@/tests/effect-test";
import {
  detectSkinVariantEffect,
  previewSkinFileEffect,
  SkinImageError,
  SkinImages,
  validateSkinDimensions,
  withSkinImageEffect,
} from "./skin";

function imageFixture(cached = false) {
  const listeners = new Set<{ type: string; listener: () => void }>();
  const image = {
    naturalWidth: 64,
    naturalHeight: 64,
    listeners,
    crossOrigin: "",
    value: "",
    addEventListener(
      type: string,
      listener: () => void,
      options?: { signal?: AbortSignal },
    ) {
      const entry = { type, listener };
      listeners.add(entry);
      options?.signal?.addEventListener("abort", () => {
        listeners.delete(entry);
      });
    },
    get src() {
      return this.value;
    },
    set src(value: string) {
      this.value = value;
      if (!cached || !value) return;
      for (const entry of listeners)
        if (entry.type === "load") entry.listener();
    },
    removeAttribute() {
      this.value = "";
    },
  };
  const service = {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The fake implements only the image members the loader uses.
    create: () => image as unknown as HTMLImageElement,
    variant: () => Result.succeed("slim" as const),
  };
  return { image, service };
}

effectTest(
  "cached images have handlers before loading and release them after detection",
  () =>
    Effect.gen(function* () {
      const { image, service } = imageFixture(true);
      const variant = yield* detectSkinVariantEffect("blob:skin").pipe(
        Effect.provideService(SkinImages, service),
      );
      assert.equal(variant, "slim");
      assert.equal(image.listeners.size, 0);
      assert.equal(image.src, "");
    }),
);

effectTest(
  "cancelling image detection removes handlers before releasing the source",
  () =>
    Effect.gen(function* () {
      const { image, service } = imageFixture();
      const pending = yield* Effect.forkChild(
        detectSkinVariantEffect("blob:skin").pipe(
          Effect.provideService(SkinImages, service),
        ),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(pending);
      assert.equal(image.listeners.size, 0);
      assert.equal(image.src, "");
    }),
);

effectTest("canvas failures remain typed and release the loaded image", () =>
  Effect.gen(function* () {
    const { image, service } = imageFixture(true);
    const { _tag, message } = yield* Effect.flip(
      detectSkinVariantEffect("blob:skin").pipe(
        Effect.provideService(SkinImages, {
          ...service,
          variant: () =>
            Result.fail(
              SkinImageError.make({ message: "Failed to get canvas context" }),
            ),
        }),
      ),
    );
    assert.deepEqual(
      { _tag, message },
      { _tag: "SkinImageError", message: "Failed to get canvas context" },
    );
    assert.equal(image.listeners.size, 0);
  }),
);

effectTest(
  "preview URLs outlive image callbacks and are released after cancellation",
  () =>
    Effect.gen(function* () {
      const { image, service } = imageFixture();
      const observed: string[] = [];
      yield* Effect.gen(function* () {
        const preview = yield* Effect.forkChild(
          previewSkinFileEffect(
            new File([], "skin.png"),
            {
              preview: (url) => {
                observed.push(url);
              },
              detected: () => {
                observed.push("detected");
              },
              failed: () => {
                observed.push("failed");
              },
            },
            {
              create: () => "blob:owned",
              revoke: (url) => {
                assert.equal(image.listeners.size, 0);
                assert.equal(image.src, "");
                observed.push(`revoke:${url}`);
              },
            },
          ),
        );
        yield* Effect.yieldNow;
        assert.deepEqual(observed, []);
        yield* Fiber.interrupt(preview);
      }).pipe(Effect.provideService(SkinImages, service));
      assert.deepEqual(observed, ["revoke:blob:owned"]);
    }),
);

test("skin dimensions preserve square, legacy, and scaled textures", () => {
  for (const [width, height] of [
    [64, 64],
    [64, 32],
    [128, 128],
    [128, 64],
  ] as const) {
    assert.ok(Result.isSuccess(validateSkinDimensions(width, height)));
  }
  for (const [width, height] of [
    [0, 0],
    [64, 0],
    [1920, 1080],
    [1402, 1122],
  ] as const) {
    const result = validateSkinDimensions(width, height);
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "SkinImageError");
  }
});

effectTest(
  "invalid images never reach the preview or variant detector and release their URLs",
  () =>
    Effect.gen(function* () {
      const { image, service } = imageFixture(true);
      image.naturalWidth = 1920;
      image.naturalHeight = 1080;
      let message = "";
      let revoked = false;
      yield* previewSkinFileEffect(
        new File([], "screenshot.png"),
        {
          preview: () => assert.fail("Invalid image reached the viewer"),
          detected: () => assert.fail("Invalid image was accepted"),
          failed: (cause) => {
            message = cause.message;
          },
        },
        {
          create: () => "blob:invalid",
          revoke: () => {
            revoked = true;
          },
        },
      ).pipe(
        Effect.provideService(SkinImages, {
          ...service,
          variant: () => assert.fail("Invalid image reached canvas detection"),
        }),
      );
      assert.match(message, /1920×1080/u);
      assert.match(message, /64×64/u);
      assert.equal(revoked, true);
    }),
);

effectTest(
  "successful detection keeps the preview URL until its owner is cancelled",
  () =>
    Effect.gen(function* () {
      const { image, service } = imageFixture(true);
      let revoked = false;
      let detected = false;
      yield* Effect.gen(function* () {
        const preview = yield* Effect.forkChild(
          previewSkinFileEffect(
            new File([], "skin.png"),
            {
              preview: () => {},
              detected: () => {
                detected = true;
              },
              failed: () => assert.fail("Unexpected image failure"),
            },
            {
              create: () => "blob:preview",
              revoke: () => {
                revoked = true;
                assert.equal(image.listeners.size, 0);
              },
            },
          ),
        );
        yield* Effect.yieldNow;
        assert.equal(detected, true);
        assert.equal(revoked, false);
        yield* Fiber.interrupt(preview);
      }).pipe(Effect.provideService(SkinImages, service));
      assert.equal(revoked, true);
    }),
);

effectTest("a superseded image load never reaches its user", () =>
  Effect.gen(function* () {
    const { image, service } = imageFixture();
    const used: unknown[] = [];
    const pending = yield* Effect.forkChild(
      withSkinImageEffect("blob:old", (loaded) => used.push(loaded)).pipe(
        Effect.provideService(SkinImages, service),
      ),
    );
    yield* Effect.yieldNow;
    const loads = [...image.listeners].filter((entry) => entry.type === "load");
    assert.equal(loads.length, 1);
    yield* Fiber.interrupt(pending);
    // A late load event from the browser finds no owner.
    for (const entry of loads) entry.listener();
    assert.deepEqual(used, []);
    assert.equal(image.listeners.size, 0);
    assert.equal(image.src, "");
  }),
);

effectTest("a loaded image is used while it is still attached", () =>
  Effect.gen(function* () {
    const { image, service } = imageFixture(true);
    const seen = yield* withSkinImageEffect(
      "https://textures.minecraft.net/texture/a",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The loader hands back the fake from `create`.
      (loaded) => (loaded as unknown as typeof image).src,
    ).pipe(Effect.provideService(SkinImages, service));
    assert.equal(seen, "https://textures.minecraft.net/texture/a");
    assert.equal(image.crossOrigin, "anonymous");
    assert.equal(image.src, "");
  }),
);
