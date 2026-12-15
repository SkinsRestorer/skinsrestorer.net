import assert from "node:assert/strict";
import { test } from "node:test";
import { LocaleProvider } from "@/lib/locale-provider";
import { click, registerDom, render } from "@/test/dom";
import { SkinStage } from "./skin-stage";

registerDom();

test("opening the skins menu repeatedly preserves a cleared skin", () => {
  const view = render(
    <LocaleProvider locale="en">
      <SkinStage />
    </LocaleProvider>,
  );
  try {
    const run = (command: string) => {
      const button = [...view.container.querySelectorAll("button")].find(
        (item) => item.textContent === command,
      );
      assert.ok(button);
      click(button);
    };
    const alt = () => view.container.querySelector("img")?.alt;
    const initial = alt();
    run("/skin clear");
    const cleared = alt();
    assert.notEqual(cleared, initial);
    run("/skins");
    run("/skins");
    run("/skins");
    assert.equal(alt(), cleared);
    assert.ok(view.container.querySelector('a[href="/studio?source=gallery"]'));
    run("/skin set xknat");
    assert.equal(alt(), initial);
  } finally {
    view.unmount();
  }
});
