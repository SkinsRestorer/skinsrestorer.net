import assert from "node:assert/strict";
import { inspect } from "node:util";
import { RegistryProvider } from "@effect/atom-react";
import { afterEach, beforeEach, spyOn, mock } from "bun:test";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { effectTest, toPromise } from "@/tests/effect-test";
import { act } from "react";
import type { SelectedSkin } from "@/lib/skin-selection";
import type { StudioPurpose } from "@/lib/studio";
import { click, render, registerDom, waitUntil } from "@/test/dom";
import { analytics } from "@/lib/analytics";
import jobTimeout from "@/test/fixtures/job-timeout.json";
import { mockFetch, untilAborted } from "@/test/fakes";
import { StudioCommandOptions } from "./studio-command-options";
import { useStudioCommandForm } from "./use-studio-command-form";

registerDom();

const noop = () => {};

// Every request fails, so the public cape list and the upload fail fast.
let fetchMock: ReturnType<typeof mockFetch>;
beforeEach(() => {
  fetchMock = mockFetch(() =>
    Response.json({ errors: [{ message: "Bad request" }] }, { status: 400 }),
  );
});
afterEach(() => {
  fetchMock.restore();
  mock.restore();
});

function Harness(props: { file: File; intent: StudioPurpose }) {
  // A fresh cache per test. Rerenders preserve the registry and its running job.
  return (
    <RegistryProvider>
      <CommandForm {...props} />
    </RegistryProvider>
  );
}

function CommandForm(props: { file: File; intent: StudioPurpose }) {
  const current: SelectedSkin = {
    token: 1,
    file: props.file,
    name: props.file.name,
    origin: "file",
    status: "ready",
    keep: { kind: "kept" },
  };
  const command = useStudioCommandForm({
    entry: "studio",
    intent: props.intent,
    file: props.file,
    variant: "classic",
    current,
    pendingGallery: undefined,
  });
  return (
    <StudioCommandOptions
      command={command}
      current={current}
      variant="classic"
      onVariant={noop}
    />
  );
}

function skinFile() {
  return new File([new Uint8Array([137, 80, 78, 71])], "skin.png", {
    type: "image/png",
  });
}

function button(container: HTMLElement, name: string) {
  const match = [...container.querySelectorAll("button")].find(
    (element) => element.textContent === name,
  );
  assert.ok(match, `No "${name}" button`);
  return match;
}

/**
 * Type like a visitor, with the input and keyup events of a keystroke. React
 * ignores values set through the element itself, and React DOM loads before
 * the DOM exists, so it watches keyup instead of input.
 */
function type(input: HTMLInputElement, value: string) {
  act(() => {
    input.focus();
    // The prototype's setter skips the value tracker React adds to the input.
    assert.ok(Reflect.set(Object.getPrototypeOf(input), "value", value, input));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });
}

test("an invalid skin name offers a one-click fix that returns focus to the name", () => {
  const view = render(<Harness file={skinFile()} intent="createcustom" />);
  const input = view.container.querySelector("input");
  assert.ok(input);
  type(input, "Lobby Skin");

  const nameError = () =>
    view.container.querySelector('[data-slot="field-error"]')?.textContent;
  assert.equal(nameError(), "Use lowercase letters, numbers, and underscores.");
  assert.equal(input.getAttribute("aria-invalid"), "true");
  const generate = button(view.container, "Generate /sr createcustom");
  assert.ok(generate.disabled);

  // A click focuses the link, which unmounts once the name is fixed.
  const fix = button(view.container, "Use lobby_skin");
  fix.focus();
  click(fix);

  assert.equal(input.value, "lobby_skin");
  assert.equal(input.getAttribute("aria-invalid"), null);
  assert.equal(nameError(), undefined);
  assert.ok(!generate.disabled);
  assert.equal(document.activeElement, input);
  view.unmount();
});

effectTest(
  "a failed upload returns focus to Generate without sending it again",
  () =>
    Effect.gen(function* () {
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const generate = button(view.container, "Generate /skin url");
      click(generate);
      assert.ok(generate.disabled);
      // The disabled button loses focus while the upload is pending.
      generate.blur();

      // The button comes back once the submit ends, after the failure shows.
      yield* waitUntil(() => !generate.disabled);
      assert.ok(
        view.container.textContent.includes("The skin was not uploaded"),
      );
      assert.equal(document.activeElement, generate);
      const uploads = fetchMock.calls.filter(
        (call) => call.init?.method === "POST",
      );
      assert.equal(uploads.length, 1);
      view.unmount();
    }),
);

const proxyResult = {
  success: true,
  job: { id: jobTimeout.jobId, status: "completed" },
  skin: { url: "skinsrestorer-axolotl://v2.example" },
};

function serveCape(respond: Parameters<typeof mockFetch>[0], stale = false) {
  fetchMock.restore();
  let reads = 0;
  fetchMock = mockFetch((url, init) => {
    if (url.endsWith("/cape-support")) {
      reads += 1;
      return Response.json({
        hasCapeGrant: true,
        capes:
          stale && reads > 1
            ? []
            : [
                {
                  uuid: "requested",
                  alias: "Ranger",
                  url: "https://textures.minecraft.net/texture/abc",
                },
              ],
      });
    }
    return respond(url, init);
  });
}

function uploadRequests() {
  return fetchMock.calls.filter((call) => call.init?.method === "POST");
}

effectTest(
  "translating the pending button keeps the command and its new label visible",
  () =>
    Effect.gen(function* () {
      const response = yield* Deferred.make<Response>();
      serveCape(() => response.pipe(Deferred.await, toPromise));
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const generate = button(view.container, "Generate /skin url");
      click(generate);
      yield* waitUntil(() => uploadRequests().length === 1);
      assert.equal(generate.textContent, "Generating…");

      // A translator can wrap an inline icon with the text that follows it.
      const walker = document.createTreeWalker(generate, NodeFilter.SHOW_TEXT);
      const label = walker.nextNode();
      assert.ok(label instanceof Text);
      const translated = document.createElement("span");
      translated.textContent = "Generando…";
      const icon = label.previousSibling;
      if (icon instanceof SVGElement)
        translated.insertBefore(icon, translated.firstChild);
      label.replaceWith(translated);

      yield* Deferred.succeed(
        response,
        Response.json({
          skin: {
            uuid: "plain",
            texture: { data: { value: "", signature: "" } },
          },
        }),
      );
      yield* waitUntil(() =>
        view.container.textContent.includes("Your command is ready"),
      );
      assert.equal(generate.textContent, "Command ready");
      assert.ok(view.container.textContent.includes("https://minesk.in/plain"));
      assert.equal(uploadRequests().length, 1);
      view.unmount();
    }),
);

const selectCape = Effect.fn("selectCape")(function* (container: HTMLElement) {
  yield* waitUntil(() => !!container.querySelector('[aria-label="Ranger"]'));
  const cape = container.querySelector<HTMLButtonElement>(
    '[aria-label="Ranger"]',
  );
  assert.ok(cape);
  click(cape);
});

effectTest(
  "an accepted cape job can be checked and copied after a timeout with one upload",
  () =>
    Effect.gen(function* () {
      const capture = spyOn(analytics, "capture").mockResolvedValue(false);
      const clipboard = spyOn(
        navigator.clipboard,
        "writeText",
      ).mockResolvedValue(undefined);
      serveCape((url) =>
        url.endsWith("/skins")
          ? Response.json(jobTimeout, { status: 504 })
          : Response.json(proxyResult),
      );
      const view = render(<Harness file={skinFile()} intent="createcustom" />);
      const { container } = view;
      const name = container.querySelector("input");
      assert.ok(name);
      type(name, "ranger");
      yield* selectCape(container);
      const generate = button(container, "Generate /sr createcustom");
      act(() => {
        generate.click();
        generate.click();
      });
      yield* waitUntil(
        () =>
          container.textContent.includes("Check status") && !generate.disabled,
      );
      assert.ok(container.textContent.includes("Upload accepted"));
      assert.ok(container.textContent.includes("Cape upload via Axolotl"));
      assert.equal(name.value, "ranger");
      click(button(container, "Check status"));
      yield* waitUntil(() =>
        container.textContent.includes("Your command is ready"),
      );
      const copy = container.querySelector<HTMLButtonElement>(
        '[aria-label="Copy Command"]',
      );
      assert.ok(copy);
      click(copy);
      yield* waitUntil(() => capture.mock.calls.length === 3);
      assert.equal(clipboard.mock.calls.length, 1);
      assert.deepEqual(clipboard.mock.calls[0], [
        '/sr createcustom ranger "skinsrestorer-axolotl://v2.example" classic',
      ]);
      assert.equal(uploadRequests().length, 1);
      const reads = fetchMock.calls.filter((call) =>
        call.url.endsWith("/jobs/job-1"),
      );
      assert.equal(reads.length, 1);
      assert.equal(reads[0]?.init?.method, "GET");
      assert.ok(!new Headers(reads[0].init.headers).has("Authorization"));
      const events = capture.mock.calls;
      assert.deepEqual(
        events.map((call) => call[0]),
        [
          "skin_command_generated",
          "skin_command_generated",
          "skin_result_copy_completed",
        ],
      );
      const details = events.map(([, properties]) => {
        assert.ok(properties && "request_id" in properties);
        return properties;
      });
      const first = details[0];
      assert.ok(first && "failure_kind" in first);
      assert.equal(first.failure_kind, "job_timeout");
      assert.equal(first.route, "axolotl");
      assert.ok(first.requested_cape);
      assert.ok(first.request_id);
      assert.ok(
        details.every((detail) => detail.request_id === first.request_id),
      );
      const recovery = details[1];
      assert.ok(recovery && "operation" in recovery);
      assert.equal(recovery.operation, "check_status");
      assert.equal(recovery.outcome, "done");
      assert.doesNotMatch(
        inspect(events),
        /ranger|skin\.png|job-1|Timed out|v2\.example/u,
      );
      view.unmount();
    }),
);

effectTest(
  "an unsupported cape refreshes the list and keeps the design during an explicit plain upload",
  () =>
    Effect.gen(function* () {
      const capture = spyOn(analytics, "capture").mockResolvedValue(false);
      serveCape(
        (url) =>
          url.endsWith("/skins")
            ? Response.json(
                { code: "unsupported_cape", error: "Provider detail" },
                { status: 400 },
              )
            : Response.json({
                skin: {
                  uuid: "plain",
                  texture: { data: { value: "", signature: "" } },
                },
              }),
        true,
      );
      const view = render(<Harness file={skinFile()} intent="createcustom" />);
      const { container } = view;
      const name = container.querySelector("input");
      assert.ok(name);
      type(name, "my_skin");
      yield* selectCape(container);
      click(button(container, "Generate /sr createcustom"));
      yield* waitUntil(
        () =>
          container.textContent.includes("This cape is no longer available") &&
          !container.querySelector('[aria-label="Ranger"]'),
      );
      assert.equal(
        fetchMock.calls.filter((call) => call.url.endsWith("/cape-support"))
          .length,
        2,
      );
      assert.equal(uploadRequests().length, 1);
      assert.ok(!container.textContent.includes("Provider detail"));
      click(button(container, "Retry without cape"));
      yield* waitUntil(() =>
        container.textContent.includes(
          "This command uses the skin without a cape",
        ),
      );
      assert.ok(
        container.textContent.includes(
          '/sr createcustom my_skin "https://minesk.in/plain" classic',
        ),
      );
      assert.equal(name.value, "my_skin");
      assert.ok(container.textContent.includes("Ranger"));
      const uploads = uploadRequests();
      assert.equal(uploads.length, 2);
      const first = uploads[0]?.init?.body;
      const second = uploads[1]?.init?.body;
      assert.ok(first instanceof FormData && second instanceof FormData);
      assert.equal(first.get("capeUuid"), "requested");
      assert.equal(second.has("capeUuid"), false);
      assert.equal(second.get("variant"), first.get("variant"));
      assert.equal(second.get("name"), first.get("name"));
      assert.equal(uploads[1]?.url, "https://api.mineskin.org/v2/queue");
      const result = capture.mock.calls[1]?.[1];
      assert.ok(result && "requested_cape" in result);
      assert.ok(result.requested_cape && !result.cape);
      assert.equal(result.route, "mineskin_anonymous");
      assert.equal(result.operation, "retry_without_cape");
      view.unmount();
    }),
);

effectTest(
  "a rate limit blocks clicks and Enter until the advertised retry time",
  () =>
    Effect.gen(function* () {
      serveCape(() =>
        Response.json(
          { code: "mineskin_rate_limited", error: "Rate limited" },
          { status: 429, headers: { "Retry-After": "30" } },
        ),
      );
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const { container } = view;
      yield* selectCape(container);
      const generate = button(container, "Generate /skin url");
      click(generate);
      yield* waitUntil(() => container.textContent.includes("Try again in "));
      assert.ok(generate.disabled);
      assert.ok(button(container, "Retry without cape").disabled);
      const form = container.querySelector("form");
      assert.ok(form);
      act(() => {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      click(generate);
      yield* waitUntil(() => container.textContent.includes("request limit"));
      assert.equal(uploadRequests().length, 1);
      view.unmount();
    }),
);

effectTest(
  "switching files cancels the previous upload without attributing it to the new design",
  () =>
    Effect.gen(function* () {
      let aborted = false;
      serveCape((_url, init) =>
        untilAborted(init?.signal, () => {
          aborted = true;
        }),
      );
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const { container } = view;
      yield* selectCape(container);
      click(button(container, "Generate /skin url"));
      yield* waitUntil(() => uploadRequests().length === 1);
      view.rerender(<Harness file={skinFile()} intent="skin-url" />);
      yield* waitUntil(
        () => aborted && !button(container, "Generate /skin url").disabled,
      );
      assert.equal(uploadRequests().length, 1);
      assert.ok(!container.textContent.includes("Check status"));
      view.unmount();
    }),
);

effectTest(
  "stopping an accepted direct upload checks the existing job on the next submit",
  () =>
    Effect.gen(function* () {
      serveCape((_url, init) =>
        Response.json(
          init?.method === "POST"
            ? { job: { id: "direct", status: "waiting" } }
            : {
                job: { id: "direct", status: "completed" },
                skin: {
                  uuid: "restored",
                  texture: { data: { value: "", signature: "" } },
                },
              },
        ),
      );
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const { container } = view;
      const generate = button(container, "Generate /skin url");
      click(generate);
      yield* waitUntil(
        () =>
          uploadRequests().length === 1 &&
          container.textContent.includes("Stop waiting"),
      );
      click(button(container, "Stop waiting"));
      yield* waitUntil(
        () =>
          container.textContent.includes("Check status") && !generate.disabled,
      );
      click(generate);
      yield* waitUntil(() =>
        container.textContent.includes("Your command is ready"),
      );
      assert.equal(uploadRequests().length, 1);
      assert.ok(
        fetchMock.calls.some(
          (call) =>
            call.url.endsWith("/queue/direct") && call.init?.method === "GET",
        ),
      );
      view.unmount();
    }),
);

effectTest(
  "a rejected job and a legacy error allow a new upload without offering a status lookup",
  () =>
    Effect.gen(function* () {
      let count = 0;
      serveCape(() =>
        Response.json(
          ++count === 1
            ? {
                error: "Rejected",
                code: "mineskin_error",
                jobId: "stopped",
                jobFailed: true,
              }
            : { error: "Legacy explanation" },
          { status: 502 },
        ),
      );
      const view = render(<Harness file={skinFile()} intent="skin-url" />);
      const { container } = view;
      yield* selectCape(container);
      const generate = button(container, "Generate /skin url");
      click(generate);
      yield* waitUntil(
        () =>
          container.textContent.includes("MineSkin could not generate") &&
          !generate.disabled,
      );
      assert.ok(!container.textContent.includes("Check status"));
      click(generate);
      yield* waitUntil(() =>
        container.textContent.includes("Legacy explanation"),
      );
      assert.equal(uploadRequests().length, 2);
      view.unmount();
    }),
);
