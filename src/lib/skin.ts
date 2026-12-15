"use client";

import { errorFields, messageFields, type MessageKey } from "./messages";
import { messageKeySchema, messageValuesSchema } from "./messages/schema";

import { Context, Effect, Layer, Result, Schema } from "effect";
import { detectVariantFromPixels } from "./skin-document";

export type SkinVariant = "classic" | "slim";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class SkinImageError extends Schema.TaggedError<
  SkinImageError,
  { readonly brand: unique symbol }
>()("SkinImageError", {
  message: Schema.String,
  messageKey: Schema.optional(messageKeySchema),
  messageValues: Schema.optional(messageValuesSchema),
  cause: Schema.optional(Schema.Unknown),
}) {}

export class SkinImages extends Context.Service<
  SkinImages,
  {
    readonly create: () => HTMLImageElement;
    /** Detect the model of a loaded image. It may throw like the canvas APIs it uses. */
    readonly variant: (
      image: HTMLImageElement,
    ) => Result.Result<SkinVariant, SkinImageError>;
  }
>()("skinsrestorer.net/lib/skin/SkinImages") {}

export function validateSkinDimensions(
  width: number,
  height: number,
): Result.Result<void, SkinImageError> {
  if (width <= 0 || height <= 0 || (width !== height && width !== height * 2))
    return Result.fail(
      SkinImageError.make({
        ...messageFields("errors.imageDimensions", { width, height }),
      }),
    );
  return Result.void;
}

/**
 * Load an image and pass it to `read` while it is still owned here. `read` runs
 * synchronously after the load and never after interruption. Handlers are
 * removed before the source is released, so a caller can revoke its URL.
 */
export function withSkinImageEffect<A>(
  imageUrl: string,
  read: (image: HTMLImageElement) => A,
  failure: MessageKey = "common.failedLoadImage",
) {
  return Effect.gen(function* () {
    const images = yield* SkinImages;
    return yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => ({
          image: images.create(),
          listeners: new AbortController(),
        }),
        catch: (cause) =>
          SkinImageError.make({
            ...messageFields("common.failedLoadImage"),
            cause,
          }),
      }),
      ({ image, listeners }) =>
        Effect.callback<A, SkinImageError>((resume) => {
          const { signal } = listeners;
          image.crossOrigin = "anonymous";
          image.addEventListener(
            "load",
            () => {
              resume(
                Effect.try({
                  try: () => read(image),
                  catch: (cause) =>
                    SkinImageError.make({
                      ...errorFields(cause, failure),
                      cause,
                    }),
                }),
              );
            },
            { signal },
          );
          image.addEventListener(
            "error",
            () => {
              resume(
                Effect.fail(
                  SkinImageError.make({
                    ...messageFields("common.failedLoadImage"),
                  }),
                ),
              );
            },
            { signal },
          );
          // Cached images can finish synchronously when src is assigned.
          const assigned = Result.try(() => {
            image.src = imageUrl;
          });
          if (Result.isFailure(assigned))
            resume(
              Effect.fail(
                SkinImageError.make({
                  ...messageFields("common.failedLoadImage"),
                  cause: assigned.failure,
                }),
              ),
            );
        }),
      ({ image, listeners }) =>
        Effect.sync(() => {
          listeners.abort();
          image.removeAttribute("src");
        }),
    );
  });
}

export const detectSkinVariantEffect = Effect.fn("Skin.detectVariant")(
  function* (imageUrl: string) {
    const images = yield* SkinImages;
    const variant = yield* withSkinImageEffect(
      imageUrl,
      (image) =>
        Result.flatMap(
          validateSkinDimensions(image.naturalWidth, image.naturalHeight),
          () => images.variant(image),
        ),
      "errors.failedDetectSkinType",
    );
    return yield* Effect.fromResult(variant);
  },
);

const browserImages: Context.Service.Shape<typeof SkinImages> = {
  create: () => new Image(),
  variant: (image) => {
    if (image.naturalWidth === image.naturalHeight * 2)
      return Result.succeed("classic");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx)
      return Result.fail(
        SkinImageError.make({ ...messageFields("errors.canvasUnavailable") }),
      );
    canvas.width = 64;
    canvas.height = 64;
    ctx.drawImage(image, 0, 0, 64, 64);
    return Result.succeed(
      detectVariantFromPixels(ctx.getImageData(0, 0, 64, 64).data),
    );
  },
};

/** Browser images for the page's Effect runtime. */
export const skinImagesLayer = Layer.succeed(SkinImages, browserImages);

const browserObjectUrls = {
  create: (blob: File) => URL.createObjectURL(blob),
  revoke: (url: string) => {
    URL.revokeObjectURL(url);
  },
};

/** Keep the preview URL alive until image callbacks finish or are cancelled. */
export function previewSkinFileEffect(
  file: File,
  events: {
    preview: (url: string) => void;
    detected: (variant: SkinVariant) => void;
    failed: (cause: SkinImageError) => void;
  },
  urls = browserObjectUrls,
) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => urls.create(file),
      catch: (cause) =>
        SkinImageError.make({
          ...messageFields("common.failedLoadImage"),
          cause,
        }),
    }),
    (url) =>
      detectSkinVariantEffect(url).pipe(
        Effect.flatMap((variant) =>
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              events.preview(url);
              events.detected(variant);
            });
            // The component displays this URL until the next selection.
            return yield* Effect.never;
          }),
        ),
        Effect.catchTag("SkinImageError", (cause) =>
          Effect.sync(() => {
            events.failed(cause);
          }),
        ),
      ),
    (url) =>
      Effect.sync(() => {
        urls.revoke(url);
      }),
  );
}

export function isValidSkinName(name: string): boolean {
  return /^[a-z0-9_]+$/u.test(name);
}
