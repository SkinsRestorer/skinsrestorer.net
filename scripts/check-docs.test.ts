import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { websiteSourceHash as hashSource } from "./check-docs";

const websiteSourceHash = (source: string) =>
  Effect.runPromise(
    hashSource(source).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

test("website source hashes ignore formatting, comments, and types", async () => {
  const original = `import { load } from "./load";
// Load the skin.
export function Skin({ id }: { id: string }) {
  return <img alt="" src={load(id)} />;
}
`;
  const formatted = `import {load} from './load'
export function Skin({id}) {
  return (
    <img
      alt=""
      src={load(id)}
    />
  )
}
`;
  assert.equal(
    await websiteSourceHash(original),
    await websiteSourceHash(formatted),
  );
  assert.equal(
    await websiteSourceHash(original.replaceAll("\n", "\r\n")),
    await websiteSourceHash(original),
  );
});

test("website source hashes change with runtime behavior", async () => {
  assert.notEqual(
    await websiteSourceHash(`export const limit = 10;`),
    await websiteSourceHash(`export const limit = 20;`),
  );
  assert.notEqual(
    await websiteSourceHash(`export const label = "Upload";`),
    await websiteSourceHash(`export const label = "Upload skin";`),
  );
});

test("website source hashes keep both NODE_ENV branches", async () => {
  for (const branch of ["production", "development"]) {
    assert.notEqual(
      await websiteSourceHash(
        `if (process.env.NODE_ENV === "${branch}") upload(1);`,
      ),
      await websiteSourceHash(
        `if (process.env.NODE_ENV === "${branch}") upload(2);`,
      ),
      branch,
    );
  }
});
