import { Option, Result, Schema } from "effect";
import { MessageError } from "./messages";
import type { SkinVariant } from "./skin";
import { ensureHttpsTextureUrl } from "./textures";
import type { StudioPurpose } from "./studio-search";

export {
  MAX_GALLERY_QUERY,
  skinSource,
  studioSearch,
  withGallerySkin,
  withoutSkinReference,
  type SkinSource,
  type StudioPurpose,
  type StudioSearch,
} from "./studio-search";

/** `/studio` lets the user choose; `/upload` and `/generator` fix the purpose. */
export type StudioEntry = "studio" | "upload" | "generator";

/**
 * The purpose an entry URL fixes. Upload and Generator always win over a
 * contradictory `intent`; on `/studio` an intent selects and fixes a purpose.
 */
export function fixedPurpose(
  entry: StudioEntry,
  intent?: StudioPurpose,
): StudioPurpose | undefined {
  if (entry === "upload") return "skin-url";
  if (entry === "generator") return "createcustom";
  return intent;
}

/** A custom skin name suggestion from a library name, such as "Forest ranger". */
export function suggestSkinName(name: string) {
  return name
    .normalize("NFKD")
    .replaceAll(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/\.png$/u, "")
    .replaceAll(/[^a-z0-9]+/gu, "_")
    .replaceAll(/^_+|_+$/gu, "");
}

/**
 * The /sr createcustom name when the name field is empty: the suggestion
 * from the PNG filename, which for a library skin is its library name.
 * The field shows it as the placeholder, so the command matches it.
 */
export function defaultSkinName(fileName: string) {
  return suggestSkinName(fileName) || "custom_skin";
}

export function generatedCommand(
  purpose: StudioPurpose,
  result: { readonly url: string; readonly name: string },
  variant: SkinVariant,
) {
  return purpose === "createcustom"
    ? `/sr createcustom ${result.name} "${result.url}" ${variant}`
    : `/skin url "${result.url}" ${variant}`;
}

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const decodeTextureValue = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      textures: Schema.Struct({ SKIN: Schema.Struct({ url: Schema.String }) }),
    }),
  ),
);

/** The textures.minecraft.net URL inside a signed texture property value. */
export function textureUrlFromValue(value: string): string | null {
  // `atob` throws on text that is not Base64.
  const text = Result.try(() => atob(value));
  if (Result.isFailure(text)) return null;
  return decodeTextureValue(text.success).pipe(
    Option.flatMap(({ textures }) =>
      Option.fromNullishOr(ensureHttpsTextureUrl(textures.SKIN.url)),
    ),
    Option.getOrNull,
  );
}

/**
 * Read the skin texture URL from a SkinsRestorer storage file. Current files
 * are JSON with a `value`; legacy files keep the value on the first line.
 */
export function readSkinFileTexture(text: string): Result.Result<
  {
    readonly url: string;
    readonly legacy: boolean;
  },
  MessageError
> {
  const parsed = decodeJson(text);
  const legacy = Option.isNone(parsed);
  const value = Option.match(parsed, {
    onNone: () => text.split("\n")[0]?.trim(),
    onSome: (json) =>
      json && typeof json === "object" && "value" in json
        ? json.value
        : undefined,
  });
  const url = typeof value === "string" ? textureUrlFromValue(value) : null;
  if (!url) return Result.fail(new MessageError("studio.noSkinUrlFoundFile"));
  return Result.succeed({ url, legacy });
}
