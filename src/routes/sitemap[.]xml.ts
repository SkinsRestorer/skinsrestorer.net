import { DateTime, Effect, Option } from "effect";
import { createFileRoute } from "@tanstack/react-router";
import { getSitePageLanguages, localizedSitePages } from "@/lib/site-pages";
import { siteUrl, getLanguageAlternates } from "@/lib/seo";
import { docFileInfo, splitLocalePath } from "@/lib/i18n";
import { runHttpEffect } from "@/lib/effect-http";

const lastModifiedTag = (date: Date | undefined) => {
  if (!date) return "";
  const parsed = DateTime.make(date);
  return Option.isSome(parsed)
    ? `<lastmod>${DateTime.formatIso(parsed.value)}</lastmod>`
    : "";
};

export const Route = createFileRoute("/sitemap.xml")({
  server: {
    handlers: {
      GET: () =>
        runHttpEffect(
          Effect.gen(function* () {
            const { source, getDocLanguages } = yield* Effect.promise(
              () => import("@/lib/source"),
            );
            const urls = [
              ...localizedSitePages.map((path) => ({
                path,
                lastModified: undefined as Date | undefined,
                languages: getSitePageLanguages(splitLocalePath(path).path),
              })),
              ...source
                .getLanguages()
                .flatMap(({ language, pages }) =>
                  pages.filter(
                    (page) => docFileInfo(page.path).locale === language,
                  ),
                )
                .map((page) => ({
                  path: page.url,
                  lastModified: page.data.lastModified,
                  languages: getDocLanguages(page.slugs),
                })),
            ];
            const entries = urls.map(
              ({ path, lastModified, languages }) =>
                `<url><loc>${new URL(path, siteUrl).href}</loc>${lastModifiedTag(lastModified)}${getLanguageAlternates(
                  splitLocalePath(path).path,
                  languages,
                )
                  .map(
                    ({ language, href }) =>
                      `<xhtml:link rel="alternate" hreflang="${language}" href="${href}"/>`,
                  )
                  .join("")}</url>`,
            );
            return new Response(
              `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries.join("")}</urlset>`,
              {
                headers: {
                  "Content-Type": "application/xml; charset=utf-8",
                  "Cache-Control": "public, max-age=3600",
                },
              },
            );
          }),
        ),
    },
  },
});
