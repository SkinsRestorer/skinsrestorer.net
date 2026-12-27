import type { DocsMetadata } from "./docs-metadata";
import { localizeHref, localizePath, type Locale } from "./i18n";

export type ResolvedLink = DocsMetadata["links"][string];

interface LinkSource {
  getPageByHref: (
    href: string,
    options: { dir?: string; language: Locale },
  ) =>
    | {
        page: {
          url: string;
          data: {
            title?: string | undefined;
            description?: string | undefined;
          };
        };
        hash?: string;
      }
    | undefined;
}

/** The folder of a content path, as `path.posix.dirname` gives it. */
function contentDir(path: string) {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return ".";
  return slash === 0 ? "/" : path.slice(0, slash);
}

/**
 * Resolve the docs links on a page for hover previews. Content links use
 * English site paths, while page URLs in other locales carry a locale prefix,
 * so look absolute links up by their localized path.
 */
export function resolveDocLinks(
  source: LinkSource,
  page: { path: string; data: { extractedReferences: { href: string }[] } },
  locale: Locale,
): Record<string, ResolvedLink> {
  const links: Record<string, ResolvedLink> = {};
  for (const { href } of page.data.extractedReferences) {
    const found = source.getPageByHref(
      href.startsWith("/") ? localizeHref(href, locale) : href,
      { dir: contentDir(page.path), language: locale },
    );
    if (!found) continue;
    const url = localizePath(found.page.url, locale);
    links[href] = {
      url: found.hash ? `${url}#${found.hash}` : url,
      title: found.page.data.title ?? "",
      ...(found.page.data.description === undefined
        ? {}
        : { description: found.page.data.description }),
    };
  }
  return links;
}
