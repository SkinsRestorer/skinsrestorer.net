import assert from "node:assert/strict";
import { before } from "node:test";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import { IDBFactory } from "fake-indexeddb";
import { act, useEffect } from "react";
import { message } from "@/lib/messages";
import { render, registerDom, waitUntil } from "@/test/dom";
import { LIBRARY_CHANNEL, LIBRARY_DB } from "../skin-library";
import { useSkinLibrary, type LibraryState } from "./use-skin-library";
import { toJson } from "@/test/json";

registerDom();

const factory = new IDBFactory();
before(() => {
  // The page's library opens the browser's IndexedDB.
  Reflect.set(globalThis, "IDBFactory", IDBFactory);
  Reflect.set(globalThis, "indexedDB", factory);
});

let shown: LibraryState = { status: "loading" };
function Probe(props: { readonly onState: (state: LibraryState) => void }) {
  const { state } = useSkinLibrary();
  const { onState } = props;
  useEffect(() => {
    onState(state);
  }, [onState, state]);
  return null;
}
const show = (state: LibraryState) => {
  shown = state;
};

const until = (done: () => boolean) =>
  waitUntil(done, () => `library state stayed ${toJson(shown)}`);

effectTest("a change in another tab reads the listing again", () =>
  Effect.gen(function* () {
    const view = render(<Probe onState={show} />);
    yield* until(() => shown.status === "ready");
    const first = shown;

    const otherTab = new BroadcastChannel(LIBRARY_CHANNEL);
    act(() => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel has no target origin.
      otherTab.postMessage({ type: "changed" });
    });
    yield* until(() => shown !== first && shown.status === "ready");
    otherTab.close();
    view.unmount();
  }),
);

effectTest("a database closed by a newer page asks for a reload", () =>
  Effect.gen(function* () {
    const view = render(<Probe onState={show} />);
    yield* until(() => shown.status === "ready");

    // Another tab opens a newer database version, so this page must close.
    const upgrade = factory.open(LIBRARY_DB, 2);
    yield* until(() => shown.status === "unavailable");
    assert.deepEqual(shown, {
      status: "unavailable",
      message: message("library.anotherTabUpdatedSkinsReloadPage"),
      reload: true,
    });
    view.unmount();
    upgrade.result.close();
  }),
);
