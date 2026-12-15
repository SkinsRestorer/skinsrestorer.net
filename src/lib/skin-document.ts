import { Effect, Result } from "effect";
import { MessageError } from "./messages";
import type { SkinVariant } from "./skin";
import { decodePng, encodePng, PngError } from "./png";
import type { PixelRect } from "./skin-paint";
import {
  filledClassicOnlyArmPixels,
  findRegion,
  SKIN_SIZE,
  skinRegions,
} from "./skin-regions";

/** The editor source of truth: straight RGBA pixels and an explicit model. */
export interface SkinDocument {
  readonly pixels: Uint8ClampedArray;
  readonly variant: SkinVariant;
}

const SKIN_BYTES = SKIN_SIZE * SKIN_SIZE * 4;
export const MAX_SKIN_FILE_BYTES = 5 * 1024 * 1024;

export class SkinFileError extends MessageError {
  override readonly name = "SkinFileError";
}

export function emptyPixels() {
  return new Uint8ClampedArray(SKIN_BYTES);
}

export function pixelOffset(x: number, y: number) {
  return (y * SKIN_SIZE + x) * 4;
}

/** The smallest rectangle of skin pixels that differ, if any do. */
export function changedRect(
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
): PixelRect | undefined {
  let left = SKIN_SIZE;
  let top = SKIN_SIZE;
  let right = -1;
  let bottom = -1;
  for (let i = 0; i < after.length; i++) {
    if (before[i] === after[i]) continue;
    const pixel = i >> 2;
    const x = pixel % SKIN_SIZE;
    const y = Math.floor(pixel / SKIN_SIZE);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right < 0) return undefined;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/**
 * Whether a legacy skin's hat shows in Java Edition. The game hides the hat
 * of a 64×32 skin when the right half of the top 32 rows has no pixel below
 * half opacity, because old skins often filled the hat with a solid color.
 */
function legacyHatVisible(legacy: Uint8ClampedArray) {
  for (let y = 0; y < 32; y++)
    for (let x = 32; x < SKIN_SIZE; x++)
      if ((legacy[pixelOffset(x, y) + 3] ?? 0) < 128) return true;
  return false;
}

/**
 * Convert a 64×32 skin to the 64×64 layout. The left arm and left leg copy the
 * right limbs with each face mirrored, as Java Edition does for legacy skins.
 * A fully opaque hat is cleared, as the game does.
 *
 * The mapping follows skinview-utils `convertSkinTo1_8` (MIT, bs-community).
 */
export function convertLegacySkin(
  legacy: Uint8ClampedArray,
): Result.Result<Uint8ClampedArray, SkinFileError> {
  if (legacy.length !== SKIN_SIZE * 32 * 4)
    return Result.fail(new SkinFileError("errors.legacyDimensions"));
  const pixels = emptyPixels();
  pixels.set(legacy);
  const copyMirrored = (
    sx: number,
    sy: number,
    w: number,
    h: number,
    dx: number,
    dy: number,
  ) => {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const from = pixelOffset(sx + w - 1 - x, sy + y);
        const to = pixelOffset(dx + x, dy + y);
        pixels.copyWithin(to, from, from + 4);
      }
  };
  copyMirrored(4, 16, 4, 4, 20, 48); // leg top
  copyMirrored(8, 16, 4, 4, 24, 48); // leg bottom
  copyMirrored(0, 20, 4, 12, 24, 52); // leg outside
  copyMirrored(4, 20, 4, 12, 20, 52); // leg front
  copyMirrored(8, 20, 4, 12, 16, 52); // leg inside
  copyMirrored(12, 20, 4, 12, 28, 52); // leg back
  copyMirrored(44, 16, 4, 4, 36, 48); // arm top
  copyMirrored(48, 16, 4, 4, 40, 48); // arm bottom
  copyMirrored(40, 20, 4, 12, 40, 52); // arm outside
  copyMirrored(44, 20, 4, 12, 36, 52); // arm front
  copyMirrored(48, 20, 4, 12, 32, 52); // arm inside
  copyMirrored(52, 20, 4, 12, 44, 52); // arm back
  if (!legacyHatVisible(legacy))
    for (let y = 0; y < 16; y++)
      for (let x = 32; x < SKIN_SIZE; x++) pixels[pixelOffset(x, y) + 3] = 0;
  return Result.succeed(pixels);
}

/**
 * Guess the arm width. Slim skins leave the fourth arm column empty on both
 * layers. This is a heuristic and the user always confirms the model.
 */
export function detectVariantFromPixels(
  pixels: Uint8ClampedArray,
): SkinVariant {
  return filledClassicOnlyArmPixels(pixels).length > 0 ? "classic" : "slim";
}

interface ImportedSkin {
  readonly document: SkinDocument;
  readonly legacy: boolean;
}

export function validateEditorSkinSize(
  width: number,
  height: number,
): Result.Result<void, SkinFileError> {
  if (width === SKIN_SIZE && (height === SKIN_SIZE || height === 32))
    return Result.void;
  return Result.fail(
    new SkinFileError("errors.editorDimensions", { width, height }),
  );
}

function skinFileError(cause: unknown) {
  if (cause instanceof SkinFileError) return cause;
  if (cause instanceof PngError)
    return new SkinFileError(cause.messageKey, cause.messageValues);
  return new SkinFileError("errors.pngCouldNotRead");
}

/** Decode a PNG file into an editor document without changing any pixel. */
export const importSkinPng = Effect.fn("Skin.importPng")(function* (
  bytes: Uint8Array,
) {
  if (bytes.byteLength > MAX_SKIN_FILE_BYTES)
    return yield* new SkinFileError("common.fileLargerThan5Mb");
  const decoded = yield* decodePng(bytes, (width, height) =>
    Effect.fromResult(validateEditorSkinSize(width, height)),
  ).pipe(Effect.mapError(skinFileError));
  const legacy = decoded.height === 32;
  const pixels = legacy
    ? yield* Effect.fromResult(convertLegacySkin(decoded.pixels))
    : decoded.pixels;
  const imported: ImportedSkin = {
    document: { pixels, variant: detectVariantFromPixels(pixels) },
    legacy,
  };
  return imported;
});

export function exportSkinPng(pixels: Uint8ClampedArray) {
  return encodePng(pixels, SKIN_SIZE, SKIN_SIZE);
}

const templateColors = {
  skin: [214, 176, 148],
  skinShade: [193, 154, 127],
  hair: [86, 62, 46],
  eyeWhite: [240, 240, 240],
  eye: [52, 72, 120],
  mouth: [150, 102, 84],
  shirt: [76, 118, 160],
  shirtShade: [62, 98, 136],
  pants: [64, 66, 92],
  shoes: [44, 44, 48],
} as const;

/**
 * A plain starter figure made in code. It does not copy any Mojang default
 * skin. The outer layer stays empty.
 */
export function createTemplate(variant: SkinVariant): SkinDocument {
  const pixels = emptyPixels();
  const set = (
    x: number,
    y: number,
    rgb: readonly [number, number, number],
  ) => {
    const at = pixelOffset(x, y);
    pixels[at] = rgb[0];
    pixels[at + 1] = rgb[1];
    pixels[at + 2] = rgb[2];
    pixels[at + 3] = 255;
  };
  for (const region of skinRegions(variant)) {
    if (region.layer !== "base") continue;
    for (let y = 0; y < region.height; y++)
      for (let x = 0; x < region.width; x++) {
        let color: readonly [number, number, number];
        const shade = region.face === "bottom" || region.face === "back";
        if (region.part === "head")
          color =
            region.face === "top" ||
            region.face === "back" ||
            (y < 2 && region.face !== "bottom")
              ? templateColors.hair
              : templateColors.skin;
        else if (region.part === "body")
          color = shade ? templateColors.shirtShade : templateColors.shirt;
        else if (region.part === "rightArm" || region.part === "leftArm")
          color =
            region.face === "top" || (region.face !== "bottom" && y < 4)
              ? templateColors.shirt
              : shade
                ? templateColors.skinShade
                : templateColors.skin;
        else
          color =
            region.face === "bottom" ||
            (region.face !== "top" && y >= region.height - 2)
              ? templateColors.shoes
              : templateColors.pants;
        set(region.x + x, region.y + y, color);
      }
  }
  const face = findRegion(variant, "head", "base", "front");
  set(face.x + 1, face.y + 4, templateColors.eyeWhite);
  set(face.x + 2, face.y + 4, templateColors.eye);
  set(face.x + 5, face.y + 4, templateColors.eye);
  set(face.x + 6, face.y + 4, templateColors.eyeWhite);
  set(face.x + 3, face.y + 6, templateColors.mouth);
  set(face.x + 4, face.y + 6, templateColors.mouth);
  return { pixels, variant };
}
