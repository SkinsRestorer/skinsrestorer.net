import { isLocale } from "@/lib/i18n";
import { createFileRoute } from "@tanstack/react-router";
import { Cause, Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

const docsImage = Effect.fn("DocsImage.route")(function* (
  splat: string | undefined,
  request: Request,
) {
  const [{ generateDocsImage }, { getPageImage, source }] = yield* Effect.all(
    [
      Effect.tryPromise({
        try: () => import("@/lib/docs-og"),
        catch: (cause) =>
          new Cause.UnknownError(cause, "Failed to load docs-og"),
      }),
      Effect.tryPromise({
        try: () => import("@/lib/source"),
        catch: (cause) =>
          new Cause.UnknownError(cause, "Failed to load source"),
      }),
    ],
    { concurrency: "unbounded" },
  );
  const segments = splat?.split("/") ?? [];
  if (segments.pop() !== "image.png")
    return new Response(null, { status: 404 });
  const locale = isLocale(segments[0]) ? segments.shift() : "en";
  const page = source.getPage(segments, locale);
  if (!page) return new Response(null, { status: 404 });
  // Aliases such as /docs-og/en/... or an untranslated locale share one
  // image, so they redirect instead of rendering it again. An untranslated
  // page can gain its own image later, so that redirect is temporary.
  const url = new URL(request.url);
  const canonical = new URL(getPageImage(page).url, url);
  if (url.pathname !== canonical.pathname)
    return new Response(null, {
      status: locale === "en" ? 301 : 302,
      headers: { Location: canonical.href },
    });
  return yield* generateDocsImage(canonical.href, {
    title: page.data.title,
    description: page.data.description,
  });
});

export const Route = createFileRoute("/docs-og/$")({
  server: {
    handlers: {
      GET: ({ params, request }) =>
        runHttpEffect(docsImage(params._splat, request)),
    },
  },
});
