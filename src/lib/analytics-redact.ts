import { Record as Rec } from "effect";
// Editor links can carry the skin in the query string or the fragment.
const textureParam = /([?&#]texture=)[^&#\s"'\\]*/giu;
// A Mojang texture URL names the skin by its hash in the path. Match it
// URL-encoded too, as it appears inside other links.
const texturePath =
  /(textures\.minecraft\.net(?:\/|%2F)texture(?:\/|%2F))[0-9a-f]+/giu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Remove editor texture hashes and Mojang texture URLs from every string in
 * an analytics event, including page URLs inside session replay data. Objects and arrays change in place.
 */
export function redactEditorParams(value: string): string;
export function redactEditorParams<T extends object>(value: T): T;
export function redactEditorParams(value: string | object): string | object {
  if (typeof value === "string")
    return value
      .replaceAll(textureParam, "$1redacted")
      .replaceAll(texturePath, "$1redacted");
  // Session replay can contain very deep trees and shared or cyclic objects.
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!isRecord(current) || seen.has(current)) continue;
    seen.add(current);
    for (const key of Rec.keys(current)) {
      const field = current[key];
      if (typeof field === "string") current[key] = redactEditorParams(field);
      else if (isRecord(field)) pending.push(field);
    }
  }
  return value;
}
