import assert from "node:assert/strict";
import { afterEach } from "bun:test";
import { Array as Arr, Effect, Order } from "effect";
import { effectTest } from "@/tests/effect-test";
import { act, useEffect } from "react";
import { render, registerDom, settle } from "@/test/dom";
import { skinFileName } from "../skin-library";
import { useDownloadSkin } from "./use-skin-library";

registerDom();

type Download = ReturnType<typeof useDownloadSkin>;

let latest: Download | undefined;
function Probe(props: { readonly onReady: (download: Download) => void }) {
  const download = useDownloadSkin();
  const { onReady } = props;
  useEffect(() => {
    onReady(download);
  }, [onReady, download]);
  return null;
}
const keep = (download: Download) => {
  latest = download;
};

/** Record links, clicks, and released URLs instead of saving files. */
function fakeBrowser() {
  const created: Blob[] = [];
  const revoked: string[] = [];
  const clicks: { href: string; download: string }[] = [];
  const originals = {
    create: Reflect.get(URL, "createObjectURL"),
    revoke: Reflect.get(URL, "revokeObjectURL"),
    click: Reflect.get(HTMLAnchorElement.prototype, "click"),
  };
  Reflect.set(URL, "createObjectURL", (blob: Blob) => {
    created.push(blob);
    return `blob:skin-${created.length}`;
  });
  Reflect.set(URL, "revokeObjectURL", (url: string) => {
    revoked.push(url);
  });
  Reflect.set(
    HTMLAnchorElement.prototype,
    "click",
    function click(this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.download });
    },
  );
  restore = () => {
    Reflect.set(URL, "createObjectURL", originals.create);
    Reflect.set(URL, "revokeObjectURL", originals.revoke);
    Reflect.set(HTMLAnchorElement.prototype, "click", originals.click);
  };
  return { created, revoked, clicks };
}

let restore = () => {};
afterEach(() => {
  restore();
});

effectTest(
  "a download saves the PNG under its file name and releases the URL afterwards",
  () =>
    Effect.gen(function* () {
      const browser = fakeBrowser();
      const view = render(<Probe onReady={keep} />);
      const png = new Blob(["png"], { type: "image/png" });
      act(() => {
        latest?.(png, "Lobby skin");
      });
      assert.deepEqual(browser.created, [png]);
      assert.deepEqual(browser.clicks, [
        { href: "blob:skin-1", download: skinFileName("Lobby skin") },
      ]);
      // The URL stays valid until the browser has started the download.
      assert.deepEqual(browser.revoked, []);
      yield* settle(10);
      assert.deepEqual(browser.revoked, ["blob:skin-1"]);
      view.unmount();
    }),
);

effectTest(
  "downloads finish and release their URLs after the component unmounts",
  () =>
    Effect.gen(function* () {
      const browser = fakeBrowser();
      const view = render(<Probe onReady={keep} />);
      act(() => {
        latest?.(new Blob(["a"]), "First");
        latest?.(new Blob(["b"]), "Second");
      });
      view.unmount();
      yield* settle(10);
      assert.equal(browser.clicks.length, 2);
      assert.deepEqual(Arr.sort(browser.revoked, Order.String), [
        "blob:skin-1",
        "blob:skin-2",
      ]);
    }),
);
