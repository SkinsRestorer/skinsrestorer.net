import assert from "node:assert/strict";
import { test } from "node:test";
import { render, registerDom } from "@/test/dom";
import { guardTranslatedDom } from "./translated-dom";

registerDom();

/** A button like Generate: a spinner appears in front of its label. */
function GenerateButton(props: { pending: boolean; done?: boolean }) {
  return (
    <button type="button">
      {props.pending && <svg data-testid="spinner" />}
      {props.pending ? "Generating" : "Generate"}
      {props.done && "Done"}
    </button>
  );
}

/**
 * Replace every text node the way Google Translate does. It uses `<font>`
 * elements; the tag does not matter to React.
 */
function translate(root: Element) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) texts.push(walker.currentNode);
  }
  for (const text of texts) {
    const translated = document.createElement("span");
    translated.textContent = `[th] ${text.data}`;
    text.replaceWith(translated);
  }
}

test("React crashes on a translated page without the guard", () => {
  const view = render(<GenerateButton pending={false} />);
  translate(view.container);
  assert.throws(() => {
    view.rerender(<GenerateButton pending />);
  });
  view.container.remove();
});

test("translated text does not stop React from adding or removing nodes", () => {
  guardTranslatedDom();
  const view = render(<GenerateButton pending={false} done />);
  const button = view.container.querySelector("button");
  assert.ok(button);
  translate(button);

  view.rerender(<GenerateButton pending />);
  assert.ok(button.querySelector("[data-testid=spinner]"));

  view.rerender(<GenerateButton pending={false} />);
  assert.equal(button.querySelector("[data-testid=spinner]"), null);
  assert.match(button.textContent, /\[th\] Generate/u);
  view.unmount();
});

test("the guard keeps errors for nodes that a translator did not touch", () => {
  guardTranslatedDom();
  const parent = document.createElement("div");
  const stranger = document.createElement("span");
  // oxlint-disable-next-line unicorn/prefer-dom-node-remove -- React calls removeChild, so the test does too.
  assert.throws(() => parent.removeChild(stranger));
  assert.throws(() =>
    parent.insertBefore(document.createElement("b"), stranger),
  );
});

test("React can replace an icon nested inside translation wrappers", () => {
  guardTranslatedDom();
  const view = render(<GenerateButton pending />);
  const button = view.container.querySelector("button");
  const spinner = view.container.querySelector("svg");
  assert.ok(button && spinner);
  const wrapper = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "font",
  );
  button.insertBefore(wrapper, spinner);
  wrapper.insertBefore(spinner, null);
  view.rerender(<GenerateButton pending={false} />);
  assert.equal(button.querySelector("svg"), null);
  view.unmount();
});
