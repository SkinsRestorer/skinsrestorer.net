import assert from "node:assert/strict";
import { afterEach, beforeEach } from "bun:test";
import { act } from "react";
import { analytics } from "@/lib/analytics";
import type { ConsentChoice } from "@/lib/analytics-consent";
import { click, render, registerDom } from "@/test/dom";
import { Feedback } from "./feedback";
import { fromJson, toJson } from "@/test/json";
import { Effect } from "effect";
import { effectTest, toPromise } from "@/tests/effect-test";

registerDom();

const url = "/docs/installation";
const version = "15.12.6";
const storageKey = `docs-feedback-${version}-${url}`;

const original = { ...analytics };
let sent: { event: string; properties?: Record<string, unknown> }[];
let accepted: boolean;

/** Fake PostHog: record events and accept them unless a test says not to. */
function stubAnalytics(consent: ConsentChoice) {
  Object.assign(analytics, {
    getConsent: () => consent,
    capture: (event: string, properties?: Record<string, unknown>) => {
      sent.push({ event, ...(properties ? { properties } : {}) });
      return Promise.resolve(accepted);
    },
  });
}

beforeEach(() => {
  sent = [];
  accepted = true;
  localStorage.clear();
  stubAnalytics("granted");
});

afterEach(() => {
  Object.assign(analytics, original);
});

function renderFeedback() {
  return render(
    <Feedback
      url={url}
      version={version}
      reportUrl="https://github.com/SkinsRestorer/skinsrestorer.net/issues/new"
    />,
  );
}

function button(container: HTMLElement, name: string) {
  const match = [...container.querySelectorAll("button")].find(
    (element) => element.textContent.trim() === name,
  );
  assert.ok(match, `No "${name}" button`);
  return match;
}

/**
 * Type like a visitor, with the input and keyup events of a keystroke. React
 * ignores values set through the element itself, and React DOM loads before
 * the DOM exists, so it watches keyup instead of input.
 */
function type(field: HTMLTextAreaElement, value: string) {
  act(() => {
    field.focus();
    // The prototype setter skips the value tracker that React adds.
    Reflect.set(Object.getPrototypeOf(field), "value", value, field);
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });
}

/** Submit the form and apply the updates after the send settles. */
function submit(container: HTMLElement) {
  return Effect.promise(() =>
    act(() => {
      button(container, "Submit").click();
      return toPromise(Effect.void);
    }),
  );
}

/** The feedback form, unmounted when the test ends. */
const mountedFeedback = Effect.acquireRelease(
  Effect.sync(renderFeedback),
  (view) =>
    Effect.sync(() => {
      view.unmount();
    }),
);

effectTest("the rating buttons form a group named by the question", () =>
  Effect.gen(function* () {
    const view = yield* mountedFeedback;
    const group = view.container.querySelector("fieldset");
    const question = document.querySelector(
      `[id="${group?.getAttribute("aria-labelledby") ?? ""}"]`,
    );
    assert.equal(question?.textContent, "Did this page help?");
    assert.deepEqual(
      [...(group?.querySelectorAll("button") ?? [])].map((rate) => [
        rate.textContent,
        rate.getAttribute("aria-pressed"),
      ]),
      [
        ["Yes", "false"],
        ["No", "false"],
      ],
    );
  }),
);

effectTest("a rating with a message is sent, remembered, and thanked", () =>
  Effect.gen(function* () {
    const view = yield* mountedFeedback;
    click(button(view.container, "Yes"));
    const field = view.container.querySelector("textarea");
    assert.ok(field);
    assert.equal(document.activeElement, field);
    assert.equal(
      button(view.container, "Yes").getAttribute("aria-pressed"),
      "true",
    );

    type(field, "  The Paper steps worked.  ");
    yield* submit(view.container);

    assert.deepEqual(sent, [
      {
        event: "docs_page_rated",
        properties: {
          url,
          version,
          opinion: "good",
          message: "The Paper steps worked.",
        },
      },
    ]);
    // Focus moves to the thank-you message.
    assert.equal(
      document.activeElement.textContent,
      "Thanks for your feedback.Submit again",
    );
    assert.equal(button(view.container, "Yes").disabled, true);
    assert.deepEqual(fromJson(localStorage.getItem(storageKey) ?? "null"), {
      opinion: "good",
      message: "The Paper steps worked.",
    });
  }),
);

effectTest("a failed send keeps the message so the visitor can try again", () =>
  Effect.gen(function* () {
    accepted = false;
    const view = yield* mountedFeedback;
    click(button(view.container, "No"));
    const field = view.container.querySelector("textarea");
    assert.ok(field);
    type(field, "Step 3 is wrong");
    yield* submit(view.container);

    assert.ok(
      view.container.textContent.includes(
        "Your feedback was not sent. Try again later.",
      ),
    );
    assert.equal(field.value, "Step 3 is wrong");
    assert.equal(localStorage.getItem(storageKey), null);

    accepted = true;
    yield* submit(view.container);
    assert.equal(sent.length, 2);
    assert.equal(view.container.querySelector("textarea"), null);
  }),
);

effectTest("a negative rating points to Discord and a GitHub report", () =>
  Effect.gen(function* () {
    const view = yield* mountedFeedback;
    click(button(view.container, "No"));
    const links = [...view.container.querySelectorAll("a")].map((link) => [
      link.textContent,
      link.getAttribute("href"),
    ]);
    assert.deepEqual(links, [
      ["ask on Discord", "/discord"],
      [
        "Report a problem with this page on GitHub",
        "https://github.com/SkinsRestorer/skinsrestorer.net/issues/new",
      ],
    ]);
  }),
);

effectTest(
  "before a cookie choice, a rating asks for one instead of a message",
  () =>
    Effect.gen(function* () {
      stubAnalytics("pending");
      const view = yield* mountedFeedback;
      click(button(view.container, "Yes"));
      assert.equal(view.container.querySelector("textarea"), null);
      assert.ok(
        view.container.textContent.includes(
          "To send it, choose an option in the cookie settings.",
        ),
      );
      button(view.container, "Cookie settings");
      assert.deepEqual(sent, []);
    }),
);

effectTest("after a decline, a rating still offers the message form", () =>
  Effect.gen(function* () {
    stubAnalytics("denied");
    const view = yield* mountedFeedback;
    click(button(view.container, "Yes"));
    assert.ok(view.container.querySelector("textarea"));
  }),
);

effectTest(
  "stored feedback shows the thanks, and submitting again reopens the form",
  () =>
    Effect.gen(function* () {
      localStorage.setItem(storageKey, toJson({ opinion: "bad", message: "" }));
      const view = yield* mountedFeedback;
      assert.equal(button(view.container, "No").disabled, true);
      assert.equal(
        button(view.container, "No").getAttribute("aria-pressed"),
        "true",
      );
      click(button(view.container, "Submit again"));

      assert.equal(localStorage.getItem(storageKey), null);
      assert.equal(button(view.container, "No").disabled, false);
      assert.equal(
        button(view.container, "No").getAttribute("aria-pressed"),
        "true",
      );
      assert.ok(view.container.querySelector("textarea"));
    }),
);
