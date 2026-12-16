/**
 * JSON text for test fixtures and assertions. Only test files import this
 * module, so it never reaches the app bundle.
 */
import assert from "node:assert/strict";
import { Option, Schema } from "effect";

const json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeOption(json);
const decode = Schema.decodeOption(json);

/** The JSON text of `value`. Throws when `value` has no JSON form. */
export const toJson = (value: unknown): string => {
  const encoded = encode(value);
  assert.ok(Option.isSome(encoded), "Fixture must be JSON serializable");
  return encoded.value;
};

/** The value of JSON `text`. Throws when `text` is not valid JSON. */
export const fromJson = (text: string): unknown => {
  const decoded = decode(text);
  assert.ok(Option.isSome(decoded), "Expected valid JSON in test response");
  return decoded.value;
};
