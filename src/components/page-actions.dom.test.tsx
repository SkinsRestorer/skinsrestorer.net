import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { registerDom, render } from "@/test/dom";
import { LLMCopyButton } from "./page-actions";

registerDom();

test("Copy page becomes available once the browser can handle the click", () => {
  const button = <LLMCopyButton markdownUrl="/docs/installation.mdx" />;
  const initial = new DOMParser().parseFromString(
    renderToStaticMarkup(button),
    "text/html",
  );
  assert.equal(initial.querySelector("button")?.disabled, true);

  const view = render(button);
  const disabled = view.container.querySelector("button")?.disabled;
  view.unmount();
  assert.equal(disabled, false);
});
