import assert from "node:assert/strict";
import { onTestFinished, test } from "bun:test";
import { LocaleProvider } from "@/lib/locale-provider";
import { registerDom, render } from "@/test/dom";
import { SkinStage } from "./skin-stage";

registerDom();

test("the hero shows the player and Skins Menu without simulated controls", () => {
  const view = render(
    <LocaleProvider locale="en">
      <SkinStage />
    </LocaleProvider>,
  );
  onTestFinished(() => {
    view.unmount();
  });
  const images = view.container.querySelectorAll("img");
  assert.equal(images.length, 2);
  assert.match(images[0]?.alt ?? "", /Minecraft character/u);
  assert.match(images[1]?.alt ?? "", /Skins Menu/u);
  assert.equal(view.container.querySelector("button"), null);
});
