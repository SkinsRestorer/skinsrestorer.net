import type { SkinVariant } from "./skin";

/** One undo step: changed pixels with their old and new RGBA bytes. */
export interface SkinPatch {
  readonly indices: Uint16Array;
  readonly before: Uint8ClampedArray;
  readonly after: Uint8ClampedArray;
  readonly variant?:
    | {
        readonly before: SkinVariant;
        readonly after: SkinVariant;
      }
    | undefined;
}

/** Collect pixel writes. A pixel keeps the value it had before the first write. */
export class PatchBuilder {
  private readonly pixels: Uint8ClampedArray;
  private readonly seen = new Set<number>();
  private readonly indices: number[] = [];
  private readonly before: number[] = [];

  constructor(pixels: Uint8ClampedArray) {
    this.pixels = pixels;
  }

  write(pixel: number, rgba: ArrayLike<number>) {
    const at = pixel * 4;
    if (!this.seen.has(pixel)) {
      if (samePixel(this.pixels, at, rgba, 0)) return false;
      this.seen.add(pixel);
      this.indices.push(pixel);
      this.before.push(...this.pixels.subarray(at, at + 4));
    }
    // Callers pass four channels, so the fallback is never used.
    for (let c = 0; c < 4; c++) this.pixels[at + c] = rgba[c] ?? 0;
    return true;
  }

  /** Return the patch, without pixels that ended at their old value. */
  finish(): SkinPatch | undefined {
    const indices: number[] = [];
    const before: number[] = [];
    const after: number[] = [];
    for (const [i, pixel] of this.indices.entries()) {
      const at = pixel * 4;
      if (samePixel(this.pixels, at, this.before, i * 4)) continue;
      indices.push(pixel);
      before.push(...this.before.slice(i * 4, i * 4 + 4));
      after.push(...this.pixels.subarray(at, at + 4));
    }
    if (indices.length === 0) return undefined;
    return {
      indices: Uint16Array.from(indices),
      before: Uint8ClampedArray.from(before),
      after: Uint8ClampedArray.from(after),
    };
  }
}

function samePixel(
  pixels: Uint8ClampedArray,
  at: number,
  rgba: ArrayLike<number>,
  from: number,
) {
  for (let c = 0; c < 4; c++)
    if (pixels[at + c] !== rgba[from + c]) return false;
  return true;
}

export function applyPatch(
  pixels: Uint8ClampedArray,
  patch: SkinPatch,
  direction: "undo" | "redo",
) {
  const source = direction === "undo" ? patch.before : patch.after;
  for (const [i, pixel] of patch.indices.entries()) {
    pixels.set(source.subarray(i * 4, i * 4 + 4), pixel * 4);
  }
}

export const HISTORY_LIMIT = 100;

export class EditHistory {
  private readonly limit: number;
  private past: SkinPatch[] = [];
  private future: SkinPatch[] = [];

  constructor(limit = HISTORY_LIMIT) {
    this.limit = limit;
  }

  push(patch: SkinPatch) {
    this.past.push(patch);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }

  undo() {
    const patch = this.past.pop();
    if (patch) this.future.push(patch);
    return patch;
  }

  redo() {
    const patch = this.future.pop();
    if (patch) this.past.push(patch);
    return patch;
  }

  clear() {
    this.past = [];
    this.future = [];
  }

  get canUndo() {
    return this.past.length > 0;
  }

  get canRedo() {
    return this.future.length > 0;
  }
}
