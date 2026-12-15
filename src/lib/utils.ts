import { Data, Option, Result, Schema } from "effect";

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

class MissingValueError extends Data.Error<{ readonly message: string }> {
  override readonly name = "MissingValueError";
  readonly _tag = "MissingValueError";
}

/** Retain falsy values. Only null and undefined signal a failed lookup. */
export function required<T>(value: T | null | undefined, description: string) {
  return Result.fromNullishOr(
    value,
    () => new MissingValueError({ message: `Missing ${description}` }),
  );
}
