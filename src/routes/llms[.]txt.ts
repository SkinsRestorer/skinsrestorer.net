import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

export const Route = createFileRoute("/llms.txt")({
  server: {
    handlers: {
      GET: () =>
        runHttpEffect(
          Effect.promise(() => import("@/lib/get-llm-text")).pipe(
            Effect.map(
              ({ getLLMIndex }) =>
                new Response(getLLMIndex(), {
                  headers: {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "public, max-age=3600",
                  },
                }),
            ),
          ),
        ),
    },
  },
});
