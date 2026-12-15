/**
 * JSON text for test fixtures and assertions. Only test files import this
 * module, so it never reaches the app bundle.
 */
import { Option, Schema } from "effect";

const json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeOption(json);
const decode = Schema.decodeOption(json);

/** The JSON text of `value`. Throws when `value` has no JSON form. */
export const toJson = (value: unknown): string =>
  Option.getOrThrow(encode(value));

/** The value of JSON `text`. Throws when `text` is not valid JSON. */
export const fromJson = (text: string): unknown =>
  Option.getOrThrow(decode(text));
