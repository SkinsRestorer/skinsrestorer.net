import assert from "node:assert/strict";
import { test } from "node:test";
import { click, registerDom, render } from "@/test/dom";
import { StudioChunkBoundary } from "./studio-chunk-boundary";

registerDom();

function UnavailableEditor(): never {
  assert.fail("Failed to fetch dynamically imported module");
}

test("a failed editor leaves the selection mounted and offers a way back", () => {
  let exits = 0;
  const view = render(
    <>
      <input defaultValue="unsaved" />
      <StudioChunkBoundary
        onExit={() => {
          exits += 1;
        }}
      >
        <UnavailableEditor />
      </StudioChunkBoundary>
    </>,
  );
  assert.equal(view.container.querySelector("input")?.value, "unsaved");
  const controls = view.container.querySelectorAll("button");
  const close = controls.item(0);
  assert.equal(close.textContent, "Close");
  assert.equal(controls.item(1).textContent, "Reload page");
  click(close);
  assert.equal(exits, 1);
  view.unmount();
});
