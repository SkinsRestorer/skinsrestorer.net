import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";
import { isLocale } from "@/lib/i18n";

export const Route = createFileRoute("/api/docs-tree/$lang")({
  server: {
    handlers: {
      GET: ({ params: { lang } }) =>
        runHttpEffect(
          Effect.gen(function* () {
            if (!isLocale(lang)) return new Response(null, { status: 404 });
            const { serializeDocsTree } = yield* Effect.promise(
              () => import("@/lib/source"),
            );
            const tree = yield* Effect.promise(() => serializeDocsTree(lang));
            return Response.json(tree);
          }),
        ),
    },
  },
});
