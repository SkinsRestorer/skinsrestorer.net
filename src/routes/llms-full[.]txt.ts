import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

export const Route = createFileRoute("/llms-full.txt")({
  server: {
    handlers: {
      GET: ({ request }) =>
        runHttpEffect(
          Effect.gen(function* () {
            const { getFullLLMText } = yield* Effect.promise(
              () => import("@/lib/get-llm-text"),
            );
            const text = yield* getFullLLMText();
            return new Response(text, {
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "public, max-age=3600",
              },
            });
          }),
          request.signal,
        ),
    },
  },
});
