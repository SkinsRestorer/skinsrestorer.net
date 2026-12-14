import { isLocale } from "@/lib/i18n";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

export const Route = createFileRoute("/{-$lang}/docs/{$}.mdx")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        runHttpEffect(
          Effect.gen(function* () {
            if (params.lang && !isLocale(params.lang))
              return new Response(null, { status: 404 });
            const { markdownResponse } = yield* Effect.promise(
              () => import("@/lib/markdown-response"),
            );
            return yield* markdownResponse(
              params._splat,
              request,
              isLocale(params.lang) ? params.lang : "en",
            );
          }),
          request.signal,
        ),
    },
  },
});
