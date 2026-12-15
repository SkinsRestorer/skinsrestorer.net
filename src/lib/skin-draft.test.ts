import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import assert from "node:assert/strict";
import { createTemplate, pixelOffset } from "./skin-document";
import type { SkinDocument } from "./skin-document";
import {
  browserStorage,
  DRAFT_KEY,
  discardDraft,
  readDraft,
  type KeyValueStorage,
} from "./skin-draft";
import { blockedStorage, memoryStorage } from "@/test/fakes";
import { legacyDraftJson } from "@/test/skins";
import { toJson } from "@/test/json";

/** Write a draft as the earlier editor version did. */
function storeDraft(
  storage: KeyValueStorage,
  document: SkinDocument,
  updatedAt: number,
) {
  return legacyDraftJson(document, updatedAt).pipe(
    Effect.andThen((json) =>
      Effect.sync(() => {
        storage.setItem(DRAFT_KEY, json);
      }),
    ),
  );
}

effectTest(
  "an earlier editor draft restores the same pixels and the chosen model",
  () =>
    Effect.gen(function* () {
      const storage = memoryStorage();
      const document = createTemplate("classic");
      document.pixels.set([1, 2, 3, 77], pixelOffset(40, 8));
      // The model is explicit, even if the pixels look like another model.
      const chosen = { pixels: document.pixels, variant: "slim" as const };
      yield* storeDraft(storage, chosen, 1234);
      const draft = yield* readDraft(storage);
      assert.equal(draft.status, "found");
      assert.deepEqual(draft.document.pixels, document.pixels);
      assert.equal(draft.document.variant, "slim");
      assert.equal(draft.updatedAt, 1234);
      assert.equal(discardDraft(storage), true);
      assert.equal((yield* readDraft(storage)).status, "none");
    }),
);

/** A draft whose PNG data is not an image. */
const draftWithBrokenPng = toJson({
  version: 1,
  variant: "classic",
  png: "AAAA",
  updatedAt: 1,
});
/** A draft from a later editor version. */
const newerDraft = toJson({ version: 2 });

effectTest(
  "damaged, newer, and blocked storage are reported without throwing",
  () =>
    Effect.gen(function* () {
      const storage = memoryStorage();
      storage.data.set(DRAFT_KEY, "{not json");
      assert.equal((yield* readDraft(storage)).status, "corrupt");
      storage.data.set(DRAFT_KEY, draftWithBrokenPng);
      assert.equal((yield* readDraft(storage)).status, "corrupt");
      storage.data.set(DRAFT_KEY, newerDraft);
      assert.equal((yield* readDraft(storage)).status, "newer");
      assert.equal((yield* readDraft(blockedStorage)).status, "unavailable");
      assert.equal((yield* readDraft(undefined)).status, "unavailable");
      assert.equal(discardDraft(blockedStorage), false);
    }),
);

effectTest("full storage stays readable, and blocked storage is reported", () =>
  Effect.gen(function* () {
    const full = memoryStorage();
    yield* storeDraft(full, createTemplate("slim"), 5);
    let writes = 0;
    full.setItem = () => {
      writes++;
      // oxlint-disable-next-line effect-native/no-throw -- Storage.setItem reports a full quota by throwing, and this fake follows that DOM contract.
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError",
      );
    };
    const scope = globalThis as { localStorage?: unknown };
    // Put the original storage back even when an assertion fails.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = scope.localStorage;
        scope.localStorage = full;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          scope.localStorage = previous;
        }),
    );
    const storage = yield* Effect.fromNullishOr(browserStorage());
    assert.equal((yield* readDraft(storage)).status, "found");
    assert.equal(writes, 0);
    scope.localStorage = blockedStorage;
    assert.equal(browserStorage(), undefined);
  }),
);
