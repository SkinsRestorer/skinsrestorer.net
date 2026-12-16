import assert from "node:assert/strict";
import { test } from "node:test";
import { useState } from "react";
import { registerDom, render } from "@/test/dom";
import { PageHydrationContext, usePageHydration } from "./use-page-hydration";

registerDom();

function Page() {
  usePageHydration();
  return <h1>Upload a skin</h1>;
}

function Shell({ pending }: { pending: boolean }) {
  const [ready, setReady] = useState(false);
  return (
    <div translate={ready ? undefined : "no"}>
      <PageHydrationContext value={setReady}>
        {pending ? null : <Page />}
      </PageHydrationContext>
    </div>
  );
}

test("translation waits for the page to commit and stays available on navigation", () => {
  const view = render(<Shell pending />);
  const shell = view.container.firstElementChild;
  assert.equal(shell?.getAttribute("translate"), "no");
  view.rerender(<Shell pending={false} />);
  assert.equal(shell.getAttribute("translate"), null);
  view.rerender(<Shell pending />);
  assert.equal(shell.getAttribute("translate"), null);
  view.unmount();
});
