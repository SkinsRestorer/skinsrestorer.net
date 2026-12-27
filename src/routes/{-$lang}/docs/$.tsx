import { createFileRoute, notFound } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { Effect } from "effect";
import { DocsPageContent } from "@/components/docs-page";
import { readDocsMetadata } from "@/lib/docs-metadata";
import { runHttpEffect } from "@/lib/effect-http";
import { getPageHead } from "@/lib/seo";
import { isLocale, type Locale, splitLocalePath } from "@/lib/i18n";

const loadPage = createIsomorphicFn()
  .server((locale: Locale, slugs: string[]) =>
    Effect.promise(() => import("@/lib/docs-page-source")).pipe(
      Effect.flatMap(({ getDocsMetadata }) => getDocsMetadata(locale, slugs)),
    ),
  )
  .client((locale: Locale, slugs: string[]) => readDocsMetadata(locale, slugs));

export const Route = createFileRoute("/{-$lang}/docs/$")({
  loader: ({ params, abortController }) => {
    const locale = params.lang ?? "en";
    const slugs = params._splat?.split("/").filter(Boolean) ?? [];
    return runHttpEffect(
      Effect.gen(function* () {
        if (!isLocale(locale)) return yield* Effect.fail(notFound());
        const page = yield* loadPage(locale, slugs);
        if (!page) return yield* Effect.fail(notFound());
        // The MDX renderer is a separate chunk, so pages outside the docs never
        // download it.
        const { preloadDocsContent } = yield* Effect.promise(
          () => import("@/lib/docs-collection"),
        );
        yield* preloadDocsContent(page.path).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              // A tab opened before this page shipped needs the new build.
              if (typeof window !== "undefined") {
                globalThis.dispatchEvent(
                  new Event("vite:preloadError", { cancelable: true }),
                );
              }
            }),
          ),
        );
        return page;
      }),
      abortController.signal,
    );
  },
  head: ({ loaderData }) => {
    if (!loaderData) return {};
    const head = getPageHead(loaderData.url, loaderData);
    return {
      ...head,
      links: [
        ...head.links,
        {
          rel: "discord:component-embed",
          type: "application/json",
          href: `https://skinsrestorer.net/discord-embed/${loaderData.locale === "en" ? "" : `${loaderData.locale}/`}${splitLocalePath(loaderData.url).path.replace(/^\/docs\/?/u, "")}`,
        },
      ],
    };
  },
  component: DocsRoute,
});

function DocsRoute() {
  const page = Route.useLoaderData();
  return <DocsPageContent {...page} />;
}
