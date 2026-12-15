import { Option, Schema } from "effect";

export { cn } from "cn";

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));

/**
 * The JSON text of a value, as a stable key for caches and React lists.
 * A value that JSON cannot hold falls back to its string form.
 */
export const jsonKey = (value: unknown) =>
  Option.getOrElse(encodeJson(value), () => String(value));

/** Return the option equal to `value`, so a UI string narrows without a cast. */
export function findOption<T extends string>(
  options: readonly T[],
  value: unknown,
): T | undefined {
  return options.find((option) => option === value);
}

/**
 * Return `value`, or throw when it is missing. Use it where a lookup cannot
 * miss unless the code around it is wrong.
 */
export function required<T>(
  value: T | null | undefined,
  description: string,
): T {
  assertInvariant(value != null, () => `Missing ${description}`);
  return value;
}

/** Defer formatting until a synchronous lookup violates its contract. */
export function assertInvariant(
  condition: boolean,
  message: () => string,
): asserts condition {
  // oxlint-disable-next-line effect-native/no-throw -- Render-time invariant failures must reach React's error boundary synchronously.
  if (!condition) throw new Error(message());
}
