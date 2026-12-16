import { runBrowserSync } from "@/lib/browser-runtime";
import { errorFields, messageFields } from "./messages";
import { messageKeySchema, messageValuesSchema } from "./messages/schema";
import { Effect, Result, Semaphore, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { readHttpBytes } from "./effect-http";
import { readPngSize } from "./png";
import {
  importSkinPng,
  MAX_SKIN_FILE_BYTES,
  validateEditorSkinSize,
} from "./skin-document";

export const TEXTURE_HOST = "textures.minecraft.net";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class TextureImportError extends Schema.TaggedError<
  TextureImportError,
  { readonly brand: unique symbol }
>()("TextureImportError", {
  message: Schema.String,
  messageKey: Schema.optional(messageKeySchema),
  messageValues: Schema.optional(messageValuesSchema),
  cause: Schema.optional(Schema.Unknown),
}) {}

const hashPattern = /^[0-9a-f]{32,64}$/iu;

/**
 * Accept a texture hash or a textures.minecraft.net texture URL. Every other
 * host is rejected, because only Mojang's texture server is trusted here.
 */
export function parseTextureReference(input: string): Result.Result<
  {
    readonly hash: string;
    readonly url: string;
  },
  TextureImportError
> {
  const value = input.trim();
  if (hashPattern.test(value)) {
    const hash = value.toLowerCase();
    return Result.succeed({
      hash,
      url: `https://${TEXTURE_HOST}/texture/${hash}`,
    });
  }
  // `URL.parse` is missing in Chrome 109, the last Windows 7 release.
  const parsed = Result.try(() => new URL(value));
  if (Result.isFailure(parsed))
    return Result.fail(
      TextureImportError.make({
        ...messageFields("texture.enterTextureHashHttpsTexturesMinecraftNet"),
      }),
    );
  const url = parsed.success;
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.hostname.toLowerCase() !== TEXTURE_HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  )
    return Result.fail(
      TextureImportError.make({
        ...messageFields("common.onlyTexturesMinecraftNetTextureUrlsCan"),
      }),
    );
  const match = /^\/texture\/([0-9a-f]{32,64})$/iu.exec(url.pathname);
  if (!match || url.search !== "" || url.hash !== "")
    return Result.fail(
      TextureImportError.make({
        ...messageFields("common.texturesMinecraftNetUrlDoesNotPoint"),
      }),
    );
  const [, digits = ""] = match;
  const hash = digits.toLowerCase();
  return Result.succeed({
    hash,
    url: `https://${TEXTURE_HOST}/texture/${hash}`,
  });
}

/** Download trusted texture bytes. Redirects are refused. */
const downloadTextureEffect = Effect.fn("Skin.downloadTexture")(function* (
  reference: string,
) {
  const { hash, url } = yield* Effect.fromResult(
    parseTextureReference(reference),
  );
  const response = yield* readHttpBytes(url, {
    timeoutMs: 15_000,
    maxBytes: MAX_SKIN_FILE_BYTES,
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "force-cache",
    }),
    Effect.mapError((cause) =>
      TextureImportError.make({
        ...messageFields(
          cause.reason === "timeout"
            ? "texture.textureDownloadTookTooLongTryAgain"
            : cause.reason === "response"
              ? "texture.textureLargerThan5Mb"
              : "texture.textureCouldNotDownloadedCheckHashConnection",
        ),
        cause,
      }),
    ),
  );
  if (!response.ok)
    return yield* TextureImportError.make({
      ...messageFields(
        response.status === 404
          ? "texture.noTextureExistsHash"
          : "errors.textureStatus",
        { status: response.status },
      ),
    });
  return { hash, bytes: response.bytes };
});

/** Download a trusted texture and open it locally. Redirects are refused. */
export const loadTextureEffect = Effect.fn("Skin.loadTexture")(function* (
  reference: string,
) {
  const { hash, bytes } = yield* downloadTextureEffect(reference);
  const imported = yield* importSkinPng(bytes).pipe(
    Effect.mapError((cause) =>
      TextureImportError.make({
        ...errorFields(cause, "texture.textureNotValidSkinPng"),
        cause,
      }),
    ),
  );
  return { ...imported, hash, bytes };
});

/** Thumbnail downloads share a few connections so visible items finish first. */
const previewPermits = runBrowserSync(Semaphore.make(6));

/**
 * Download a texture for display only. The PNG header and size are checked,
 * and the browser decodes the image. Opening a skin still uses
 * `loadTextureEffect`, which decodes and validates every pixel.
 */
export const loadTexturePreviewEffect = Effect.fn("Skin.loadTexturePreview")(
  function* (reference: string) {
    const { bytes } = yield* previewPermits.withPermits(1)(
      downloadTextureEffect(reference),
    );
    yield* readPngSize(bytes).pipe(
      Result.flatMap(({ width, height }) =>
        validateEditorSkinSize(width, height),
      ),
      Result.mapError((cause) =>
        TextureImportError.make({
          ...errorFields(cause, "texture.textureNotValidSkinPng"),
          cause,
        }),
      ),
      Effect.fromResult,
    );
    return new Blob([bytes], { type: "image/png" });
  },
);
