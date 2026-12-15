import { messageFields } from "./messages";
import { messageKeySchema, messageValuesSchema } from "./messages/schema";
import { Effect, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { readHttpJson } from "./effect-http";
import { localizePath, type Locale } from "./i18n";
import type { SkinVariant } from "./skin";
import { parseTextureReference } from "./skin-texture";
import type { StudioPurpose } from "./studio";
import { isGalleryId } from "./studio-search";

export const GALLERY_URL = "https://cool-skins.skinsrestorer.net/list.json";

export interface GallerySkin {
  readonly id: string;
  readonly name: string;
  readonly textureUrl: string;
  readonly variant: SkinVariant;
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class GalleryError extends Schema.TaggedError<
  GalleryError,
  { readonly brand: unique symbol }
>()("GalleryError", {
  message: Schema.String,
  messageKey: Schema.optional(messageKeySchema),
  messageValues: Schema.optional(messageValuesSchema),
}) {}

/**
 * The catalog shape. Entries are decoded one at a time, so one entry with a
 * missing or wrong field does not fail the whole gallery.
 */
const catalogSchema = Schema.Struct({
  version: Schema.Literal(1),
  skins: Schema.Array(Schema.Unknown),
});

const decodeCatalog = Schema.decodeUnknownOption(catalogSchema);

const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    skinId: Schema.String,
    skinName: Schema.String,
    value: Schema.String,
    signature: Schema.String,
  }),
);

// The base64 `value` of a gallery entry: Minecraft's textures property.
const decodeTextures = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      textures: Schema.Struct({
        SKIN: Schema.Struct({
          url: Schema.String,
          metadata: Schema.optional(
            Schema.Struct({ model: Schema.optional(Schema.Unknown) }),
          ),
        }),
      }),
    }),
  ),
);

export interface GalleryCatalog {
  readonly skins: readonly GallerySkin[];
  /** Entries left out because they were invalid or unsafe. */
  readonly skipped: number;
}

const galleryError = () =>
  GalleryError.make({
    ...messageFields("gallery.galleryCouldNotLoadedTryAgain"),
  });

/** Decode catalog metadata, accepting only Minecraft texture URLs. */
export function parseGalleryCatalog(
  input: unknown,
): Result.Result<GalleryCatalog, GalleryError> {
  const catalog = decodeCatalog(input);
  if (catalog._tag === "None") return Result.fail(galleryError());
  return galleryEntries(catalog.value);
}

/** One checked entry, or undefined when it is invalid or unsafe. */
function galleryEntry(input: unknown): GallerySkin | undefined {
  const decoded = decodeEntry(input);
  if (decoded._tag === "None") return undefined;
  const skin = decoded.value;
  if (
    !isGalleryId(skin.skinId) ||
    !skin.skinName.trim() ||
    skin.skinName.length > 120 ||
    skin.value.length > 16_384 ||
    !skin.signature ||
    skin.signature.length > 4096
  )
    return undefined;
  // `atob` throws on text that is not Base64.
  const json = Result.try(() => atob(skin.value));
  if (Result.isFailure(json)) return undefined;
  const textures = decodeTextures(json.success);
  if (textures._tag === "None") return undefined;
  const texture = textures.value.textures.SKIN;
  const reference = parseTextureReference(texture.url);
  if (Result.isFailure(reference)) return undefined;
  const model = texture.metadata?.model;
  if (model !== undefined && model !== "slim" && model !== "classic")
    return undefined;
  return {
    id: skin.skinId,
    name: skin.skinName.trim(),
    textureUrl: reference.success.url,
    variant: model === "slim" ? "slim" : "classic",
  };
}

/**
 * Keep the valid entries. One bad entry is skipped and counted, so it does
 * not hide the rest of the gallery. The catalog fails only when it has
 * entries and none of them are valid. A repeated id keeps its first entry.
 */
function galleryEntries(
  catalog: typeof catalogSchema.Type,
): Result.Result<GalleryCatalog, GalleryError> {
  if (catalog.skins.length > 1000) return Result.fail(galleryError());
  const ids = new Set<string>();
  const skins: GallerySkin[] = [];
  for (const entry of catalog.skins) {
    const skin = galleryEntry(entry);
    if (!skin || ids.has(skin.id)) continue;
    ids.add(skin.id);
    skins.push(skin);
  }
  if (skins.length === 0 && catalog.skins.length > 0)
    return Result.fail(galleryError());
  return Result.succeed({
    skins,
    skipped: catalog.skins.length - skins.length,
  });
}

/** Fetch the official catalog only. Browsing never writes to the library. */
export const loadGalleryEffect = Effect.fn("Skin.loadGallery")(function* () {
  const response = yield* readHttpJson(GALLERY_URL, catalogSchema, {
    timeoutMs: 15_000,
    maxBytes: 2 * 1024 * 1024,
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    }),
    Effect.mapError(galleryError),
  );
  if (!response.ok) return yield* galleryError();
  // readHttpJson already decoded the schema, so only entries are checked.
  const catalog = yield* Effect.fromResult(galleryEntries(response.data));
  if (catalog.skipped > 0)
    yield* Effect.logWarning("Skipped invalid gallery entries.").pipe(
      Effect.annotateLogs({ skipped: catalog.skipped }),
    );
  return catalog.skins;
});

function normalizeSearch(text: string) {
  return text
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036F]/gu, "")
    .toLowerCase();
}

/** Letters and digits only, so "darkknight" finds "Dark Knight". */
function compactSearch(text: string) {
  return text.replaceAll(/[^\p{L}\p{N}]/gu, "");
}

interface SearchName {
  readonly words: string;
  readonly compact: string;
}

/** Normalized names, kept per entry so each keystroke skips Unicode work. */
const searchNames = new WeakMap<GallerySkin, SearchName>();

/**
 * Match entries whose name contains every word, ignoring case, accents,
 * spaces, and punctuation inside a word.
 */
export function searchGallery(skins: readonly GallerySkin[], query: string) {
  const words = normalizeSearch(query)
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => ({ word, compact: compactSearch(word) }));
  if (words.length === 0) return skins;
  return skins.filter((skin) => {
    let name = searchNames.get(skin);
    if (name === undefined) {
      const normalized = normalizeSearch(skin.name);
      name = { words: normalized, compact: compactSearch(normalized) };
      searchNames.set(skin, name);
    }
    const { words: text, compact } = name;
    return words.every(
      (word) =>
        text.includes(word.word) ||
        (word.compact !== "" && compact.includes(word.compact)),
    );
  });
}

/** Public catalog IDs only; browser library IDs never appear in links. */
export function galleryPermalink(
  id: string,
  locale: Locale,
  purpose?: StudioPurpose,
) {
  const search = new URLSearchParams({ skin: id });
  if (purpose) search.set("intent", purpose);
  return `${localizePath("/studio", locale)}?${search}`;
}
