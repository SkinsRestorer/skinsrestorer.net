import assert from "node:assert/strict";
import { Effect, Schema } from "effect";
import { effectTest } from "@/tests/effect-test";
import { version } from "../../documentation/verified-release.json";
import { docsSchema, docsFrontmatterSchema } from "./docs-schema";

const metadata = {
  title: "Setup",
  icon: "Book",
  description: "Set up the plugin",
  docType: "how-to",
  appliesTo: "Servers",
  reviewed: "2026-11-06",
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
    assert.deepEqual(decoded, { ...metadata, version, full: true });
  }),
);

effectTest.each([
  { title: "" },
  { icon: "" },
  { description: "" },
  { docType: "guide" },
  { reviewed: "2026-02-30" },
  { version: "15" },
  { version: "0.0.0" },
])("rejects invalid editorial metadata %o", (patch) =>
  Effect.gen(function* () {
    const decoded = yield* Effect.exit(decode({ ...metadata, ...patch }));
    assert.equal(decoded._tag, "Failure");
  }),
);

effectTest("exposes the same validation contract to Fumadocs", () =>
  Effect.gen(function* () {
    // Standard Schema validators may answer synchronously or with a promise.
    const result = yield* Effect.promise(() =>
      Promise.resolve(docsFrontmatterSchema["~standard"].validate(metadata)),
    );
    assert.equal(result.issues, undefined);
    assert.deepEqual(result.value, { ...metadata, version });
  }),
);
