/**
 * Skin fixtures shared by unit tests. Only test files import this module, so
 * it never reaches the app bundle.
 */
import { Effect } from "effect";
import { encodePngSync } from "@/lib/png";
import type { SkinDocument } from "@/lib/skin-document";
import { bytesToBase64 } from "@/lib/skin-draft";
import { toJson } from "./json";

/**
 * The stored value of a draft from the earlier editor version, which kept one
 * draft in local storage before the skin library existed.
 */
export function legacyDraftJson(
  document: Pick<SkinDocument, "pixels" | "variant">,
  updatedAt: number,
) {
  return Effect.fromResult(encodePngSync(document.pixels, 64, 64)).pipe(
    Effect.map((png) =>
      toJson({
        version: 1,
        variant: document.variant,
        png: bytesToBase64(png),
        updatedAt,
      }),
    ),
  );
}

/** An IndexedDB factory that the browser blocks, as in some private windows. */
export const blockedIndexedDb: Pick<IDBFactory, "open"> = {
  open: () => {
    // oxlint-disable-next-line effect-native/no-throw -- IDBFactory.open reports a blocked database by throwing, and this fake follows that DOM contract.
    throw new DOMException("blocked", "SecurityError");
  },
};
