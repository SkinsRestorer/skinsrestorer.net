import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

export const Route = createFileRoute("/api/csp-report")({
  server: {
    handlers: {
      POST: ({ request }) =>
        runHttpEffect(
          Effect.promise(() => import("@/lib/csp-report")).pipe(
            Effect.flatMap(({ handleCspReport }) => handleCspReport(request)),
          ),
        ),
    },
  },
});
