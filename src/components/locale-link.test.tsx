import assert from "node:assert/strict";
import { Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { LocaleContext } from "@/lib/i18n-react";
import type { Locale } from "@/lib/i18n";
import { getLinkTarget } from "@/lib/link-target";
import { LocaleLink } from "./locale-link";

function render(
  href: string,
  locale: Locale = "en",
  props: Omit<React.ComponentProps<typeof LocaleLink>, "href"> = {},
) {
  const rootRoute = createRootRoute();
  const docsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
    component: () => (
      <LocaleContext value={locale}>
        <LocaleLink href={href} {...props}>
          Link
        </LocaleLink>
      </LocaleContext>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([docsRoute]),
    history: createMemoryHistory({ initialEntries: ["/docs/current?tab=a"] }),
  });
  return Effect.promise(() => router.load()).pipe(
    Effect.map(() => {
      const html = renderToString(<RouterProvider router={router} />);
      const anchor = /<a\b[^>]*>/u.exec(html)?.[0] ?? "";
      return {
        router,
        href: /href="([^"]*)"/u.exec(anchor)?.[1]?.replaceAll("&amp;", "&"),
        current: anchor.includes('aria-current="page"'),
      };
    }),
  );
}

effectTest(
  "a fragment link keeps its fragment and does not mark the page current",
  () =>
    Effect.gen(function* () {
      const link = yield* render("#privacy");
      assert.equal(link.href, "#privacy");
      assert.equal(link.current, false);
    }),
);

effectTest("a link to another page keeps its fragment", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs/features#gallery");
    assert.equal(link.href, "/docs/features#gallery");
  }),
);

effectTest(
  "preloading a link with a fragment matches the page without the fragment",
  () =>
    Effect.gen(function* () {
      const { router } = yield* render("/docs/features#gallery");
      const target = getLinkTarget(
        "/docs/features#gallery",
        "en",
        router.options,
      );
      assert.ok(target);
      const location = router.buildLocation(target);
      assert.equal(location.pathname, "/docs/features");
      assert.equal(location.hash, "gallery");
    }),
);

effectTest("non-ASCII fragments are encoded once", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs/installation#установка", "ru");
    assert.equal(
      link.href,
      "/ru/docs/installation#%D1%83%D1%81%D1%82%D0%B0%D0%BD%D0%BE%D0%B2%D0%BA%D0%B0",
    );
  }),
);

effectTest("localized links keep their query and fragment", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs/features?mode=a#gallery", "ru");
    assert.equal(link.href, "/ru/docs/features?mode=a#gallery");
  }),
);

effectTest("a parent page link is not marked as the current page", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs");
    assert.equal(link.href, "/docs");
    assert.equal(link.current, false);
  }),
);

effectTest("a link to the current page is marked as the current page", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs/current?tab=a");
    assert.equal(link.current, true);
  }),
);

effectTest("the sidebar's own current page marking is kept", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs", "en", { "aria-current": "page" });
    assert.equal(link.current, true);
  }),
);

effectTest("relative and query-only links keep their href", () =>
  Effect.gen(function* () {
    for (const href of ["./other", "other.mdx", "../other", "?q=1"]) {
      const link = yield* render(href, "ru");
      assert.equal(link.href, href);
    }
  }),
);

effectTest("a repeated query key is not rewritten", () =>
  Effect.gen(function* () {
    const link = yield* render("/docs/features?a=1&a=2", "es");
    assert.equal(link.href, "/es/docs/features?a=1&a=2");
  }),
);
