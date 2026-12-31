import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSENT_STORAGE_KEY } from "./analytics-consent";
import { HttpError } from "./effect-http";
import { createAnalytics, postHogConfig } from "./analytics";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";

function setup(stored?: string) {
  const items = new Map<string, string>();
  if (stored !== undefined) items.set(CONSENT_STORAGE_KEY, stored);
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
  const calls: string[] = [];
  const reports: unknown[] = [];
  let loads = 0;
  const posthog = {
    init: (token: string) => {
      calls.push(`init ${token}`);
      return undefined;
    },
    capture: (event: string) => {
      calls.push(`capture ${event}`);
      return { uuid: "1", event, properties: {} };
    },
    captureException: (error: unknown, fields?: unknown) => {
      reports.push(fields);
      calls.push(`exception ${String(error)}`);
      return { uuid: "1", event: "$exception", properties: {} };
    },
    opt_in_capturing: () => {
      calls.push("opt_in");
    },
    opt_out_capturing: () => {
      calls.push("opt_out");
    },
  };
  const analytics = createAnalytics({
    token: "phc_test",
    storage: () => storage,
    loadPostHog: () => {
      loads++;
      return Promise.resolve(posthog);
    },
  });
  return {
    analytics,
    reports,
    calls,
    items,
    loads: () => loads,
  };
}

/** Wait one real millisecond, so the PostHog load and its callbacks run. */
const settle = Effect.sleep(1);

effectTest(
  "without a choice, PostHog is not loaded and events are not sent",
  () =>
    Effect.gen(function* () {
      const { analytics, loads, calls } = setup();
      analytics.startIfAnswered();
      assert.equal(analytics.getConsent(), "pending");
      const sent = yield* Effect.promise(() =>
        analytics.capture("editor_exported_png"),
      );
      assert.equal(sent, false);
      yield* settle;
      assert.equal(loads(), 0);
      assert.deepEqual(calls, []);
    }),
);

effectTest("a stored decline starts PostHog in cookieless mode", () =>
  Effect.gen(function* () {
    const { analytics, loads, calls } = setup("0");
    analytics.startIfAnswered();
    assert.equal(analytics.getConsent(), "denied");
    const sent = yield* Effect.promise(() =>
      analytics.capture("editor_exported_png"),
    );
    assert.equal(sent, true);
    assert.equal(loads(), 1);
    assert.deepEqual(calls, ["init phc_test", "capture editor_exported_png"]);
  }),
);

effectTest("declining a first visit stores the choice and starts PostHog", () =>
  Effect.gen(function* () {
    const { analytics, items, calls } = setup();
    analytics.decline();
    yield* settle;
    assert.equal(items.get(CONSENT_STORAGE_KEY), "0");
    assert.deepEqual(calls, ["init phc_test"]);
  }),
);

effectTest("a stored allow loads and initializes PostHog once", () =>
  Effect.gen(function* () {
    const { analytics, loads, calls } = setup("1");
    analytics.startIfAnswered();
    const sent = yield* Effect.promise(() =>
      analytics.capture("editor_exported_png"),
    );
    assert.equal(sent, true);
    assert.equal(loads(), 1);
    assert.deepEqual(calls, ["init phc_test", "capture editor_exported_png"]);
  }),
);

effectTest(
  "allowing stores the choice, notifies listeners, and starts PostHog",
  () =>
    Effect.gen(function* () {
      const { analytics, items, calls } = setup();
      let notified = 0;
      analytics.subscribe(() => {
        notified++;
      });
      analytics.allow();
      yield* settle;
      assert.equal(items.get(CONSENT_STORAGE_KEY), "1");
      assert.equal(analytics.getConsent(), "granted");
      assert.equal(notified, 1);
      assert.deepEqual(calls, ["init phc_test", "capture $opt_in"]);
    }),
);

effectTest(
  "declining after allowing switches the same instance to cookieless",
  () =>
    Effect.gen(function* () {
      const { analytics, items, calls } = setup("1");
      analytics.startIfAnswered();
      yield* settle;
      analytics.decline();
      assert.equal(items.get(CONSENT_STORAGE_KEY), "0");
      const sent = yield* Effect.promise(() =>
        analytics.capture("editor_exported_png"),
      );
      assert.equal(sent, true);
      assert.deepEqual(calls, [
        "init phc_test",
        "opt_out",
        "capture editor_exported_png",
      ]);
      // Allowing again reuses the same instance instead of a second init.
      analytics.allow();
      assert.deepEqual(calls.slice(3), ["opt_in"]);
    }),
);

effectTest("declining while PostHog loads starts it without an $opt_in", () =>
  Effect.gen(function* () {
    const { analytics, calls, loads } = setup();
    analytics.allow();
    analytics.decline();
    yield* settle;
    assert.equal(loads(), 1);
    assert.deepEqual(calls, ["init phc_test"]);
  }),
);

effectTest("a decline in another tab switches this tab to cookieless", () =>
  Effect.gen(function* () {
    const { analytics, items, calls } = setup("1");
    analytics.startIfAnswered();
    yield* settle;
    let notified = 0;
    analytics.subscribe(() => {
      notified++;
    });
    items.set(CONSENT_STORAGE_KEY, "0");
    analytics.syncStoredConsent();
    assert.equal(analytics.getConsent(), "denied");
    assert.equal(notified, 1);
    assert.deepEqual(calls, ["init phc_test", "opt_out"]);
    // The same value again changes nothing.
    analytics.syncStoredConsent();
    assert.equal(notified, 1);
    assert.equal(calls.length, 2);
  }),
);

effectTest(
  "an allow in another tab starts PostHog without a second $opt_in",
  () =>
    Effect.gen(function* () {
      const { analytics, items, calls } = setup();
      assert.equal(analytics.getConsent(), "pending");
      items.set(CONSENT_STORAGE_KEY, "1");
      analytics.syncStoredConsent();
      yield* settle;
      assert.equal(analytics.getConsent(), "granted");
      assert.deepEqual(calls, ["init phc_test"]);
    }),
);

effectTest("caught errors reach PostHog only after the visitor answers", () =>
  Effect.gen(function* () {
    const pending = setup();
    const error = new Error("render failed");
    const sentEarly = yield* Effect.promise(() =>
      pending.analytics.captureException(error),
    );
    assert.equal(sentEarly, false);
    assert.equal(pending.loads(), 0);

    const { analytics, calls } = setup("0");
    const sent = yield* Effect.promise(() => analytics.captureException(error));
    assert.equal(sent, true);
    assert.deepEqual(calls, [
      "init phc_test",
      "exception Error: render failed",
    ]);
  }),
);

effectTest(
  "HTTP reports include a Ray ID without the request cause or message",
  () =>
    Effect.gen(function* () {
      const { analytics, calls, reports } = setup("1");
      const error = HttpError.make({
        reason: "response",
        rayId: "0123456789abcdef",
        message: "private",
        cause: new Error("private"),
      });
      yield* Effect.promise(() => analytics.captureException(error));
      assert.deepEqual(reports, [{ cf_ray: "0123456789abcdef" }]);
      assert.equal(calls.at(-1), "exception Error: HTTP response");
    }),
);

test("cookieless journeys use one page draw without sampling exceptions or replay twice", () => {
  for (const draw of [0.049, 0.05, 0.749, 0.75]) {
    const config = postHogConfig(draw);
    assert.equal(config.autocapture, false);
    assert.equal(config.capture_pageleave, false);
    assert.equal(config.capture_performance.web_vitals, draw < 0.05);
    assert.equal(config.session_recording.sampleRate, 0.05);
    for (const event of [
      "$pageview",
      "$exception",
      "$snapshot",
      "skin_command_generated",
      "skin_result_copy_completed",
      "skin_library_action_completed",
      "outbound_link_clicked",
    ]) {
      const result = config.before_send({
        uuid: "test",
        event,
        properties: {
          distinct_id: "$posthog_cookieless",
          action: "download",
          $current_url: "/upload?texture=private",
        },
      });
      if (event !== "$exception" && event !== "$snapshot" && draw >= 0.75)
        assert.equal(result, null);
      else
        assert.equal(
          result?.properties["$current_url"],
          "/upload?texture=redacted",
        );
    }
  }
});

test("returning visitors keep the same funnel sample across page loads", () => {
  const decisions = new Set<boolean>();
  for (let i = 0; i < 100; i++) {
    const properties = { distinct_id: `visitor-${i}` };
    const capture = (event: string, draw: number) =>
      postHogConfig(draw).before_send({ uuid: "test", event, properties });
    const kept = capture("$pageview", 0) !== null;
    decisions.add(kept);
    assert.equal(capture("skin_command_generated", 0.99) !== null, kept);
    assert.equal(capture("skin_result_copy_completed", 0.5) !== null, kept);
    assert.ok(capture("$exception", 0.99));
    assert.ok(capture("$snapshot", 0.99));
  }
  assert.equal(decisions.size, 2);
});

test("performance and library selections use a separate five percent sample", () => {
  for (const event of ["$web_vitals", "skin_library_action_completed"]) {
    const input = {
      uuid: "test",
      event,
      properties: { action: "select", $current_url: "/upload?texture=private" },
    };
    assert.equal(postHogConfig(0.05).before_send(input), null);
    assert.deepEqual(postHogConfig(0.049).before_send(input)?.properties, {
      action: "select",
      $current_url: "/upload?texture=redacted",
      sample_rate: 0.05,
    });
  }
});
