import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Schema } from "effect";
import { effectTest } from "@/tests/effect-test";
import { docsSchema, docsFrontmatterSchema } from "./docs-schema";

const metadata = {
  title: "Setup",
  icon: "Book",
  description: "Set up the plugin",
  docType: "how-to",
  appliesTo: "Servers",
  reviewed: "2026-11-06",
  version: "15.0.0",
};
const decode = Schema.decodeUnknownEffect(docsSchema);

effectTest("preserves page metadata and strips unsupported fields", () =>
  Effect.gen(function* () {
    const decoded = yield* decode({
      ...metadata,
      full: true,
      _openapi: { source: "test" },
      extra: true,
    });
    assert.deepEqual(decoded, { ...metadata, full: true });
  }),
);

effectTest.each([
  { title: "" },
  { icon: "" },
  { description: "" },
  { docType: "guide" },
  { reviewed: "2026-02-30" },
  { version: "15" },
])("rejects invalid editorial metadata %o", (patch) =>
  Effect.gen(function* () {
    const decoded = yield* Effect.exit(decode({ ...metadata, ...patch }));
    assert.equal(decoded._tag, "Failure");
  }),
);

test("exposes the same validation contract to Fumadocs", async () => {
  const result = await docsFrontmatterSchema["~standard"].validate(metadata);
  assert.equal(result.issues, undefined);
  assert.deepEqual(result.value, metadata);
});
