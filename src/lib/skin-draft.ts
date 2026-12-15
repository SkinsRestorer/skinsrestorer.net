import { Effect, Option, Result, Schema } from "effect";
import type { SkinVariant } from "./skin";
import {
  importSkinPng,
  SkinFileError,
  type SkinDocument,
} from "./skin-document";

export const DRAFT_KEY = "skinsrestorer:editor:draft";
const DRAFT_VERSION = 1;

/** The storage methods the editor uses. Every call can throw in a browser. */
export type KeyValueStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

const variantSchema = Schema.Literals(["classic", "slim"]);
const draftSchema = Schema.Struct({
  version: Schema.Literal(DRAFT_VERSION),
  variant: variantSchema,
  png: Schema.String,
  updatedAt: Schema.Finite,
});
const versionSchema = Schema.Struct({ version: Schema.Finite });
const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x80_00)
    binary += String.fromCodePoint(...bytes.subarray(i, i + 0x80_00));
  return btoa(binary);
}

function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i) ?? 0;
  return bytes;
}

/**
 * Return localStorage, or undefined when the browser blocks it. Full
 * storage is still returned: reads work, and each write handles its error.
 */
export function browserStorage(): KeyValueStorage | undefined {
  // A blocked storage throws when it is read, or already when it is accessed.
  return Result.getOrUndefined(
    Result.try(() => {
      const storage = globalThis.localStorage;
      storage.getItem(DRAFT_KEY);
      return storage;
    }),
  );
}

export type DraftReadResult =
  | { readonly status: "none" | "unavailable" | "corrupt" | "newer" }
  | {
      readonly status: "found";
      readonly document: SkinDocument;
      readonly updatedAt: number;
    };

const draftStatus = (
  status: "none" | "unavailable" | "corrupt" | "newer",
): DraftReadResult => ({ status });

/** The stored PNG, or None when it is damaged or not 64×64. */
const decodeStoredSkin = (png: string, variant: SkinVariant) =>
  Effect.try({
    try: () => base64ToBytes(png),
    catch: () => new SkinFileError("errors.pngCouldNotRead"),
  }).pipe(
    Effect.flatMap(importSkinPng),
    Effect.map((imported) =>
      imported.legacy
        ? Option.none<SkinDocument>()
        : // Keep the model the user chose, not the detected one.
          Option.some({ pixels: imported.document.pixels, variant }),
    ),
    Effect.orElseSucceed(() => Option.none<SkinDocument>()),
  );

/** Read the saved draft. A damaged draft is reported and left for the user to discard. */
export const readDraft = Effect.fn("SkinDraft.read")(function* (
  storage: Pick<KeyValueStorage, "getItem"> | undefined,
) {
  if (!storage) return draftStatus("unavailable");
  const read = Option.liftThrowable(() => storage.getItem(DRAFT_KEY))();
  if (Option.isNone(read)) return draftStatus("unavailable");
  const raw = read.value;
  if (raw === null) return draftStatus("none");
  const parsed = decodeJson(raw);
  if (Option.isNone(parsed)) return draftStatus("corrupt");
  const value = parsed.value;
  const version = Schema.decodeUnknownOption(versionSchema)(value);
  if (version._tag === "Some" && version.value.version > DRAFT_VERSION)
    return draftStatus("newer");
  const draft = Schema.decodeUnknownOption(draftSchema)(value);
  if (draft._tag === "None") return draftStatus("corrupt");
  const document = yield* decodeStoredSkin(
    draft.value.png,
    draft.value.variant,
  );
  if (Option.isNone(document)) return draftStatus("corrupt");
  const found: DraftReadResult = {
    status: "found",
    document: document.value,
    updatedAt: draft.value.updatedAt,
  };
  return found;
});

export function discardDraft(storage: KeyValueStorage | undefined) {
  return Result.isSuccess(
    Result.try(() => {
      storage?.removeItem(DRAFT_KEY);
    }),
  );
}
