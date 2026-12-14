import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSENT_STORAGE_KEY } from "./analytics-consent";
import { createAnalytics } from "./analytics";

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
    captureException: (error: unknown) => {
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
    calls,
    items,
    loads: () => loads,
  };
}

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

test("without a choice, PostHog is not loaded and events are not sent", async () => {
  const { analytics, loads, calls } = setup();
  analytics.startIfAnswered();
  assert.equal(analytics.getConsent(), "pending");
  assert.equal(await analytics.capture("editor_exported_png"), false);
  await settle();
  assert.equal(loads(), 0);
  assert.deepEqual(calls, []);
});

test("a stored decline starts PostHog in cookieless mode", async () => {
  const { analytics, loads, calls } = setup("0");
  analytics.startIfAnswered();
  assert.equal(analytics.getConsent(), "denied");
  assert.equal(await analytics.capture("editor_exported_png"), true);
  assert.equal(loads(), 1);
  assert.deepEqual(calls, ["init phc_test", "capture editor_exported_png"]);
});

test("declining a first visit stores the choice and starts PostHog", async () => {
  const { analytics, items, calls } = setup();
  analytics.decline();
  await settle();
  assert.equal(items.get(CONSENT_STORAGE_KEY), "0");
  assert.deepEqual(calls, ["init phc_test"]);
});

test("a stored allow loads and initializes PostHog once", async () => {
  const { analytics, loads, calls } = setup("1");
  analytics.startIfAnswered();
  assert.equal(await analytics.capture("editor_exported_png"), true);
  assert.equal(loads(), 1);
  assert.deepEqual(calls, ["init phc_test", "capture editor_exported_png"]);
});

test("allowing stores the choice, notifies listeners, and starts PostHog", async () => {
  const { analytics, items, calls } = setup();
  let notified = 0;
  analytics.subscribe(() => {
    notified++;
  });
  analytics.allow();
  await settle();
  assert.equal(items.get(CONSENT_STORAGE_KEY), "1");
  assert.equal(analytics.getConsent(), "granted");
  assert.equal(notified, 1);
  assert.deepEqual(calls, ["init phc_test", "capture $opt_in"]);
});

test("declining after allowing switches the same instance to cookieless", async () => {
  const { analytics, items, calls } = setup("1");
  analytics.startIfAnswered();
  await settle();
  analytics.decline();
  assert.equal(items.get(CONSENT_STORAGE_KEY), "0");
  assert.equal(await analytics.capture("editor_exported_png"), true);
  assert.deepEqual(calls, [
    "init phc_test",
    "opt_out",
    "capture editor_exported_png",
  ]);
  // Allowing again reuses the same instance instead of a second init.
  analytics.allow();
  assert.deepEqual(calls.slice(3), ["opt_in"]);
});

test("declining while PostHog loads starts it without an $opt_in", async () => {
  const { analytics, calls, loads } = setup();
  analytics.allow();
  analytics.decline();
  await settle();
  assert.equal(loads(), 1);
  assert.deepEqual(calls, ["init phc_test"]);
});

test("a decline in another tab switches this tab to cookieless", async () => {
  const { analytics, items, calls } = setup("1");
  analytics.startIfAnswered();
  await settle();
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
});

test("an allow in another tab starts PostHog without a second $opt_in", async () => {
  const { analytics, items, calls } = setup();
  assert.equal(analytics.getConsent(), "pending");
  items.set(CONSENT_STORAGE_KEY, "1");
  analytics.syncStoredConsent();
  await settle();
  assert.equal(analytics.getConsent(), "granted");
  assert.deepEqual(calls, ["init phc_test"]);
});

test("caught errors reach PostHog only after the visitor answers", async () => {
  const pending = setup();
  const error = new Error("render failed");
  assert.equal(await pending.analytics.captureException(error), false);
  assert.equal(pending.loads(), 0);

  const { analytics, calls } = setup("0");
  assert.equal(await analytics.captureException(error), true);
  assert.deepEqual(calls, ["init phc_test", "exception Error: render failed"]);
});
