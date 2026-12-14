import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";
import { isLocale } from "@/lib/i18n";

export const Route = createFileRoute("/api/search/$lang")({
  server: {
    handlers: {
      GET: ({ params: { lang } }) =>
        runHttpEffect(
          Effect.gen(function* () {
            if (!isLocale(lang)) return new Response(null, { status: 404 });
            const { docsSearchIndex } = yield* Effect.promise(
              () => import("@/lib/docs-search"),
            );
            return yield* docsSearchIndex(lang);
          }),
        ),
    },
  },
});
