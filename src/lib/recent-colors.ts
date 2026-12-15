import { Option, Result, Schema } from "effect";
import type { KeyValueStorage } from "./skin-draft";
import type { Rgba } from "./skin-paint";

/** The editor shows this many recent colors. */
const RECENT_COLOR_LIMIT = 8;
export const RECENT_COLORS_KEY = "skinsrestorer:editor-recent-colors";
const VERSION = 1;

const json = Schema.fromJsonString(Schema.Unknown);

type RecentColorsRead =
  | { readonly status: "found"; readonly colors: Rgba[] }
  | { readonly status: "none" | "corrupt" | "newer" | "unavailable" };

function sameColor(a: Rgba, b: Rgba) {
  return a.every((value, i) => value === b[i]);
}

function isRgba(value: unknown): value is Rgba {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255,
    )
  );
}

/** Put a color first. A color that is already in the list moves to the front. */
export function addRecentColor(list: readonly Rgba[], color: Rgba): Rgba[] {
  return [color, ...list.filter((c) => !sameColor(c, color))].slice(
    0,
    RECENT_COLOR_LIMIT,
  );
}

/**
 * Read the stored recent colors. Invalid entries make the whole value
 * corrupt. A value from a newer version is left alone.
 */
export function readRecentColors(
  storage: KeyValueStorage | undefined,
): RecentColorsRead {
  if (!storage) return { status: "unavailable" };
  // A blocked storage throws on every access.
  const stored = Result.try(() => storage.getItem(RECENT_COLORS_KEY));
  if (Result.isFailure(stored)) return { status: "unavailable" };
  const text = stored.success;
  if (text === null) return { status: "none" };
  const parsed = Schema.decodeOption(json)(text);
  if (Option.isNone(parsed)) return { status: "corrupt" };
  const value = parsed.value;
  if (!value || typeof value !== "object") return { status: "corrupt" };
  const { version, colors } = value as { version?: unknown; colors?: unknown };
  if (typeof version === "number" && version > VERSION)
    return { status: "newer" };
  if (
    version !== VERSION ||
    !Array.isArray(colors) ||
    !colors.every((color) => isRgba(color))
  )
    return { status: "corrupt" };
  let list: Rgba[] = [];
  // Oldest first. Chrome 109 has no toReversed.
  for (let index = colors.length - 1; index >= 0; index--) {
    const color = colors[index];
    if (color)
      list = addRecentColor(list, [color[0], color[1], color[2], color[3]]);
  }
  return { status: "found", colors: list };
}

/**
 * The colors to show after a read, or undefined to keep the current ones. An
 * empty store clears the list, so clearing site data in another tab applies
 * here too. Corrupt, newer, or blocked storage keeps the colors in memory.
 */
export function shownRecentColors(read: RecentColorsRead): Rgba[] | undefined {
  if (read.status === "found") return read.colors;
  if (read.status === "none") return [];
  return undefined;
}

/**
 * Store the recent colors. It returns false when the browser blocks storage
 * or the storage is full; the editor then keeps the colors in memory.
 */
export function writeRecentColors(
  storage: KeyValueStorage | undefined,
  colors: readonly Rgba[],
) {
  if (!storage) return false;
  const text = Schema.encodeOption(json)({
    version: VERSION,
    colors: colors.slice(0, RECENT_COLOR_LIMIT),
  });
  if (Option.isNone(text)) return false;
  return Result.isSuccess(
    Result.try(() => {
      storage.setItem(RECENT_COLORS_KEY, text.value);
    }),
  );
}
