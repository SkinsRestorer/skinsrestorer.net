import assert from "node:assert/strict";
import { test } from "node:test";
import { registerDom } from "@/test/dom";
import { drawLayer, type LayerCache } from "./texture-layer";

registerDom();

test("a missing cache context paints directly without reusing a stale layer", () => {
  const events: string[] = [];
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const layer = document.createElement("canvas");
  const cache: { current: LayerCache | null } = {
    current: { key: "base", canvas: layer },
  };
  const target = {
    canvas,
    fillStyle: "",
    globalAlpha: 1,
    save: () => events.push("save"),
    scale: (x: number, y: number) => events.push(`scale ${x} ${y}`),
    fillRect: () => events.push("direct"),
    restore: () => events.push("restore"),
    drawImage: (image: unknown) => {
      assert.equal(image, layer);
      events.push("draw");
    },
  };
  const draw = (key: string) => {
    drawLayer(target, cache, key, 64, (ctx) => {
      ctx.fillRect(0, 0, 1, 1);
    });
  };
  draw("base");
  // Happy DOM has no 2D context for the new cache canvas.
  draw("outer");
  assert.deepEqual(events, ["draw", "save", "scale 4 4", "direct", "restore"]);
  assert.equal(cache.current?.key, "base");
});
