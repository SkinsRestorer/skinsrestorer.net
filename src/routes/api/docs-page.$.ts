import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";
import { isLocale } from "@/lib/i18n";

export const Route = createFileRoute("/api/docs-page/$")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        runHttpEffect(
          Effect.gen(function* () {
            const path = params._splat;
            if (!path?.endsWith(".json"))
              return new Response(null, { status: 404 });
            const [locale, ...slugs] = path
              .slice(0, -".json".length)
              .split("/");
            if (!isLocale(locale)) return new Response(null, { status: 404 });
            const { getDocsMetadata } = yield* Effect.promise(
              () => import("@/lib/docs-page-source"),
            );
            const page = yield* getDocsMetadata(locale, slugs);
            return page
              ? Response.json(page)
              : new Response(null, { status: 404 });
          }),
          request.signal,
        ),
    },
  },
});
