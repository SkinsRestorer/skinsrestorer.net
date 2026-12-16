import {
  notFound,
  redirect,
  type ParsedLocation,
} from "@tanstack/react-router";
import { Effect } from "effect";
import { isLocale, splitLocalePath } from "./i18n";
import { loadMessages } from "./messages";
import { siteUrl } from "./seo";
import { getSiteRedirect, redirectLocation } from "./site-redirects";

// Parent guards run before child loaders. Router handles failures as navigation
// signals, while a successful beforeLoad value becomes serializable route context.
export const preparePage = Effect.fn("routing.preparePage")(function* (
  location: Pick<ParsedLocation, "pathname" | "href">,
) {
  const target = getSiteRedirect(location.pathname);
  if (target)
    return yield* Effect.fail(
      redirect({
        href: redirectLocation(
          target.destination,
          new URL(location.href, siteUrl),
        ),
        statusCode: target.status,
      }),
    );
  return yield* loadMessages(splitLocalePath(location.pathname).locale);
});

export const checkPageLocale = Effect.fn("routing.checkPageLocale")(function* (
  lang: string | undefined,
  location: Pick<ParsedLocation, "pathname" | "searchStr" | "hash">,
) {
  if (lang && !isLocale(lang)) return yield* Effect.fail(notFound());
  if (lang === "en")
    return yield* Effect.fail(
      redirect({
        href: `${splitLocalePath(location.pathname).path}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
        statusCode: 308,
      }),
    );
  return undefined;
});
