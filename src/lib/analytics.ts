import { Deferred, Effect, Random, Result, Schema } from "effect";
import { sampleByDistinctId } from "posthog-js/customizations";
import type { PostHog, PostHogConfig } from "posthog-js";
import type { AnalyticsEvent, AnalyticsProperties } from "./analytics-events";
import { redactEditorParams } from "./analytics-redact";
import {
  CONSENT_STORAGE_KEY,
  type ConsentChoice,
  type ConsentStorage,
  readConsent,
  writeConsent,
} from "./analytics-consent";
import { HttpError, runHttpEffect } from "./effect-http";
import { browserStorage } from "./i18n";
import {
  isProductionOrigin,
  POSTHOG_HOST,
  POSTHOG_UI_HOST,
} from "./posthog-hosts";

/** The PostHog chunk did not load. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class PostHogLoadError extends Schema.TaggedError<
  PostHogLoadError,
  { readonly brand: unique symbol }
>()("PostHogLoadError", { cause: Schema.Unknown }) {}

interface PostHogClient extends Pick<
  PostHog,
  "capture" | "captureException" | "opt_in_capturing" | "opt_out_capturing"
> {
  init: (token: string, config: Partial<PostHogConfig>) => unknown;
}

interface AnalyticsOptions {
  /** The PostHog project token. Without it, the site sends nothing. */
  token: string | undefined;
  storage: () => ConsentStorage | undefined;
  /** Import PostHog. The site calls it only after the visitor answers the banner. */
  loadPostHog: () => Promise<PostHogClient>;
}

const analyticsSampleRate = 0.75;
const sampleVisitor = sampleByDistinctId(analyticsSampleRate);
const diagnosticSampleRate = 0.05;

// Draw once when the visitor answers, without setting a cookie or creating an
// identifier. Keep related measurements on the same page in the same sample.
export function postHogConfig(draw: number) {
  const sampled = draw < diagnosticSampleRate;
  return {
    api_host: POSTHOG_HOST,
    ui_host: POSTHOG_UI_HOST,
    defaults: "2025-05-24",
    // PostHog reads and writes the choice under the site's own key.
    consent_persistence_name: CONSENT_STORAGE_KEY,
    // "Allow" uses PostHog's cookie and storage. "Decline" stores nothing in
    // the browser: PostHog captures without an identifier and groups events
    // with a server-side hash. Without a choice, PostHog captures nothing.
    cookieless_mode: "on_reject",
    capture_exceptions: true,
    capture_dead_clicks: {
      // PostHog sees DOM changes only. Rotating a WebGL model and opening the
      // native file picker change nothing it can observe, so they made up
      // most dead clicks. A custom list replaces the default selectors.
      css_selector_ignorelist: [
        ".ph-no-deadclick",
        ".ph-no-capture",
        "input[type=file]",
        "[data-no-dead-click]",
      ],
    },
    // Studio outcomes and outbound links have their own explicit events.
    autocapture: false,
    capture_pageleave: false,
    session_recording: {
      sampleRate: 0.05,
      // Replay snapshots reach before_send uncompressed, so the redaction
      // below also covers texture URLs in recorded pages. The request that
      // carries them is still compressed.
      compress_events: false,
    },
    capture_performance: {
      web_vitals: sampled,
      web_vitals_attribution: sampled,
    },
    debug: import.meta.env.DEV,
    // Texture links identify a skin; keep them out of events and replays.
    before_send: (event) => {
      // Replay has its own session sample. Never drop individual snapshots.
      if (event.event === "$exception" || event.event === "$snapshot")
        return redactEditorParams(event);

      if (
        event.event === "$web_vitals" ||
        (event.event === "skin_library_action_completed" &&
          event.properties["action"] === "select")
      ) {
        if (!sampled) return null;
        event.properties["sample_rate"] = diagnosticSampleRate;
        return redactEditorParams(event);
      }

      // Keep funnels and return visits together. Cookieless visitors share
      // one sentinel ID, so use the page draw without storing an identifier.
      const id: unknown = event.properties["distinct_id"];
      if (typeof id === "string" && id !== "" && id !== "$posthog_cookieless") {
        const kept = sampleVisitor(event);
        return kept ? redactEditorParams(kept) : null;
      }
      if (draw >= analyticsSampleRate) return null;
      event.properties["sample_rate"] = analyticsSampleRate;
      return redactEditorParams(event);
    },
  } satisfies Partial<PostHogConfig>;
}

// PostHog names its entries ph_<token>_* and ph_<feature>_<token>, such as
// ph_conv_<token>.
function removePostHogEntries(storage: Storage, token: string) {
  const keys = Array.from({ length: storage.length }, (_, index) =>
    storage.key(index),
  );
  for (const key of keys) {
    if (key?.startsWith("ph_") && key.includes(token)) storage.removeItem(key);
  }
}

/**
 * Remove the PostHog cookie and storage entries. Opting out clears most of
 * them, but PostHog keeps its tab ID in session storage, and a load failure
 * leaves entries from an earlier visit.
 */
function clearPostHogStorage(token: string) {
  const name = `ph_${token}_posthog`;
  // Nothing to remove when storage is unavailable.
  Result.try(() => {
    removePostHogEntries(localStorage, token);
    removePostHogEntries(sessionStorage, token);
  });
  // PostHog sets the cookie on the parent domain, so remove both variants.
  const expired = `${name}=; Max-Age=0; Path=/`;
  // oxlint-disable-next-line unicorn/no-document-cookie -- Remove a cookie that PostHog set.
  document.cookie = expired;
  const parent = location.hostname.split(".").slice(-2).join(".");
  // oxlint-disable-next-line unicorn/no-document-cookie -- Remove a cookie that PostHog set.
  document.cookie = `${expired}; Domain=.${parent}`;
}

/**
 * Hold the analytics choice and start PostHog in the matching mode. PostHog
 * is imported only after the visitor answers the banner, so before a choice
 * the browser does not load or contact PostHog.
 */
export function createAnalytics(options: AnalyticsOptions) {
  const listeners = new Set<() => void>();
  let consent: ConsentChoice | undefined;
  let client: Deferred.Deferred<PostHogClient | undefined> | undefined;
  let started: PostHogClient | undefined;

  const getConsent = () => (consent ??= readConsent(options.storage()));

  const setConsent = (choice: Exclude<ConsentChoice, "pending">) => {
    writeConsent(options.storage(), choice);
    consent = choice;
    for (const listener of listeners) listener();
  };

  const clearStorage = () => {
    if (options.token && typeof document !== "undefined")
      clearPostHogStorage(options.token);
  };

  /**
   * Switch PostHog to cookieless capture, stop session replay, and delete
   * its storage.
   */
  const switchToCookieless = () => {
    // In cookieless mode, opting out also discards the session recorder.
    if (started) started.opt_out_capturing();
    else void runHttpEffect(startPostHog());
    clearStorage();
  };

  /** Import and initialize PostHog, unless consent changed meanwhile. */
  const loadPostHog = (token: string) =>
    Effect.tryPromise({
      try: () => options.loadPostHog(),
      catch: (cause) => PostHogLoadError.make({ cause }),
    }).pipe(
      Effect.flatMap((posthog) =>
        Random.next.pipe(
          Effect.map((draw) => {
            if (getConsent() === "pending") {
              client = undefined;
              return undefined;
            }
            if (!started) {
              posthog.init(token, postHogConfig(draw));
              started = posthog;
              // An earlier visit may have left entries before a decline.
              if (getConsent() === "denied") clearStorage();
            }
            return posthog;
          }),
        ),
      ),
      // Try again on the next page view or choice.
      Effect.catchTag("PostHogLoadError", () =>
        Effect.sync(() => {
          client = undefined;
          return undefined;
        }),
      ),
    );

  /**
   * Start PostHog once. Every caller shares the same start, which finishes
   * even when the caller that began it stops waiting.
   */
  const startPostHog = (): Effect.Effect<PostHogClient | undefined> =>
    Effect.gen(function* () {
      const token = options.token;
      if (!token) return undefined;
      if (client) return yield* Deferred.await(client);
      const done = yield* Deferred.make<PostHogClient | undefined>();
      client = done;
      return yield* loadPostHog(token).pipe(
        Effect.onExit((exit) => Deferred.done(done, exit)),
        Effect.uninterruptible,
      );
    });

  /** Send through PostHog once it starts, if the visitor answered the banner. */
  const sendWhenAnswered = (
    send: (posthog: PostHogClient) => unknown,
  ): Promise<boolean> =>
    getConsent() === "pending"
      ? Promise.resolve(false)
      : runHttpEffect(
          startPostHog().pipe(
            Effect.map(
              (posthog) => posthog !== undefined && send(posthog) !== undefined,
            ),
          ),
        );

  return {
    getConsent,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Start analytics on page load when the visitor answered before. */
    startIfAnswered: () => {
      if (getConsent() === "pending") return;
      void runHttpEffect(startPostHog());
    },
    /** Start PostHog capture. */
    allow: () => {
      setConsent("granted");
      // PostHog already ran on this page and was stopped: start it again.
      // Both paths record the choice as an $opt_in event.
      if (started) started.opt_in_capturing();
      else
        void runHttpEffect(
          startPostHog().pipe(
            Effect.tap((posthog) =>
              Effect.sync(() => {
                // A decline while PostHog loaded makes this a cookieless start.
                if (getConsent() === "granted") posthog?.capture("$opt_in");
              }),
            ),
          ),
        );
    },
    /**
     * Switch PostHog to cookieless capture, stop session replay, and delete
     * its cookie and storage.
     */
    decline: () => {
      setConsent("denied");
      switchToCookieless();
    },
    /**
     * Apply a choice that another tab stored. Without this, a tab opened
     * before the visitor declined elsewhere keeps using PostHog's cookie and
     * writes it again.
     */
    syncStoredConsent: () => {
      const previous = consent;
      consent = readConsent(options.storage());
      if (consent === previous) return;
      for (const listener of listeners) listener();
      if (consent === "granted") {
        // The other tab already recorded the $opt_in event.
        if (started) started.opt_in_capturing({ captureEventName: false });
        else void runHttpEffect(startPostHog());
      } else if (consent === "denied") switchToCookieless();
    },
    /**
     * Send an event once the visitor answered the banner. Resolves to whether
     * PostHog accepted it.
     */
    capture: <E extends AnalyticsEvent>(
      event: E,
      ...[properties]: AnalyticsProperties<E>
    ): Promise<boolean> =>
      sendWhenAnswered((posthog) => posthog.capture(event, properties)),
    /**
     * Report an error that the page caught and showed as an error page.
     * PostHog records only uncaught errors on its own. Like `capture`, it
     * sends nothing before the visitor answers the banner.
     */
    captureException: (caught: unknown): Promise<boolean> =>
      sendWhenAnswered((posthog) =>
        Schema.is(HttpError)(caught)
          ? posthog.captureException(
              new Error(`HTTP ${caught.reason}`),
              caught.rayId ? { cf_ray: caught.rayId } : {},
            )
          : posthog.captureException(caught),
      ),
  };
}

const ahrefsKey = "aer4SuKmVEAedLgr3jfsYA";

/**
 * Load Ahrefs Analytics on every page. It sets no cookies and stores nothing
 * in the browser, so it needs no consent. Ahrefs sends a page view after each
 * pushState and popstate, using data-page-location when it differs from the
 * last address it sent. The history wrappers and the popstate listener are
 * added before the script loads, so they redact the address before Ahrefs
 * reads it.
 */
function startAhrefs() {
  const script = document.createElement("script");
  const redactLocation = () => {
    script.dataset["pageLocation"] = redactEditorParams(location.href);
  };
  for (const method of ["pushState", "replaceState"] as const) {
    const original = history[method];
    history[method] = (...args: Parameters<History["pushState"]>) => {
      original.apply(history, args);
      redactLocation();
    };
  }
  addEventListener("popstate", redactLocation);
  script.src = "https://analytics.ahrefs.com/analytics.js";
  script.dataset["key"] = ahrefsKey;
  script.async = true;
  redactLocation();
  document.head.insertAdjacentElement("beforeend", script);
}

const browser = typeof window !== "undefined";

const production =
  browser &&
  import.meta.env.PROD &&
  isProductionOrigin(globalThis.location.origin);

export const analytics = createAnalytics({
  token: production ? import.meta.env["VITE_POSTHOG_KEY"] : undefined,
  storage: () => (browser ? browserStorage() : undefined),
  // The option is a Promise, so tests can pass a fake client.
  loadPostHog: () =>
    runHttpEffect(
      Effect.tryPromise({
        try: () => import("posthog-js"),
        catch: (cause) => PostHogLoadError.make({ cause }),
      }).pipe(Effect.map((module) => module.posthog)),
    ),
});

if (browser) {
  // Another tab changed the choice, or the visitor cleared site data.
  globalThis.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === CONSENT_STORAGE_KEY || event.key === null)
      analytics.syncStoredConsent();
  });
  analytics.startIfAnswered();
  if (production) startAhrefs();
}
