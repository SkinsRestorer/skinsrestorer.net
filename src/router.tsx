import { createRouter } from "@tanstack/react-router";
import { Effect } from "effect";
import { analytics } from "./lib/analytics";
import { runHttpEffect } from "./lib/effect-http";
import { splitLocalePath } from "./lib/i18n";
import { loadMessages } from "./lib/messages";
import { watchNavigationsForStaleChunks } from "./lib/stale-chunks";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  const router = createRouter({
    routeTree,
    defaultPreload: "intent",
    scrollRestoration: true,
    // The error page catches render errors, so PostHog would not see them.
    defaultOnCatch: (error) => {
      void analytics.captureException(error);
    },
    // Hydration skips route beforeLoad, so load the page's catalog here.
    // If it cannot load, the page still hydrates, with English text.
    hydrate: () =>
      runHttpEffect(
        loadMessages(splitLocalePath(globalThis.location.pathname).locale).pipe(
          Effect.catch(() => Effect.logDebug("Route preload failed")),
        ),
      ),
  });
  watchNavigationsForStaleChunks(router);
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

declare module "@tanstack/react-start" {
  interface Register {
    ssr: true;
    router: ReturnType<typeof getRouter>;
  }
}
