import { Effect } from "effect";
import { getBreadcrumbItems } from "fumadocs-core/breadcrumb";
import { flattenTree } from "fumadocs-core/page-tree";
import { resolveDocLinks } from "./docs-links";
import type { DocsMetadata } from "./docs-metadata";
import { docFileInfo, localizePath, type Locale } from "./i18n";
import { getDocLanguages, getPageImage, source } from "./source";

/** The HTML and its metadata file use the same source and navigation order. */
export const getDocsMetadata = Effect.fn("Docs.getMetadata")(function* (
  locale: Locale,
  slugs: string[],
) {
  const page = source.getPage(slugs, locale);
  if (!page) return undefined;
  // Link references load with the page content.
  const { extractedReferences = [] } = yield* Effect.promise(() =>
    page.data.load(),
  );
  const links = resolveDocLinks(
    source,
    { path: page.path, data: { extractedReferences } },
    locale,
  );
  // Sidebar shortcuts repeat pages from other sections. Count each page once,
  // at its first position, so previous and next links agree in both
  // directions. Shortcut URLs in meta files have no locale prefix.
  const sequence = [
    ...new Set(
      flattenTree(source.getPageTree(locale).children)
        .filter((item) => !item.external)
        .map((item) => localizePath(item.url, locale)),
    ),
  ];
  const pages = new Map(
    source
      .getPages(locale)
      .map((entry) => [localizePath(entry.url, locale), entry]),
  );
  const position = sequence.indexOf(localizePath(page.url, locale));
  const footerLink = (offset: number) => {
    const url = position === -1 ? undefined : sequence[position + offset];
    const target = url === undefined ? undefined : pages.get(url);
    return target
      ? {
          url: localizePath(target.url, locale),
          name: target.data.title,
          description: target.data.description,
        }
      : undefined;
  };
  const home = source.getPage([], locale);
  const breadcrumbs = [
    ...(home && home !== page
      ? [{ name: home.data.title, url: localizePath(home.url, locale) }]
      : []),
    // Folders without an index page have no URL to link to.
    ...getBreadcrumbItems(page.url, source.getPageTree(locale), {
      includePage: true,
    }).flatMap(({ name, url }) =>
      typeof name === "string" && url
        ? [{ name, url: localizePath(url, locale) }]
        : [],
    ),
  ];
  const previous = footerLink(-1);
  const next = footerLink(1);
  return {
    path: page.path,
    url: localizePath(page.url, locale),
    locale,
    contentLocale: docFileInfo(page.path).locale,
    alternatives: getDocLanguages(slugs),
    title: page.data.title,
    description: page.data.description,
    ...(page.data.full === undefined ? {} : { full: page.data.full }),
    version: page.data.version,
    appliesTo: page.data.appliesTo,
    reviewed: page.data.reviewed,
    image: getPageImage(page).url,
    links,
    breadcrumbs,
    neighbours: {
      ...(previous === undefined ? {} : { previous }),
      ...(next === undefined ? {} : { next }),
    },
  } satisfies DocsMetadata;
});
