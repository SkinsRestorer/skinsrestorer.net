import { Result } from "effect";
import { required } from "@/lib/utils";

type LayerContext = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "scale"
  | "restore"
  | "canvas"
  | "drawImage"
  | "fillStyle"
  | "fillRect"
  | "globalAlpha"
>;

export interface LayerCache {
  key: string;
  canvas: HTMLCanvasElement;
}

/** Cache a square overlay at its native resolution. If the browser runs out
 * of canvas contexts, paint the same layer inside the visible canvas's clip. */
export function drawLayer(
  target: LayerContext,
  cache: { current: LayerCache | null },
  key: string,
  size: number,
  paint: (context: LayerContext) => void,
) {
  const { width, height, ownerDocument } = target.canvas;
  if (cache.current?.key !== key) {
    const layer = ownerDocument.createElement("canvas");
    layer.width = size;
    layer.height = size;
    const context = required(layer.getContext("2d"), "2D canvas context");
    if (Result.isFailure(context)) {
      target.save();
      target.scale(width / size, height / size);
      paint(target);
      target.restore();
      return;
    }
    paint(context.success);
    cache.current = { key, canvas: layer };
  }
  target.drawImage(cache.current.canvas, 0, 0, width, height);
}
