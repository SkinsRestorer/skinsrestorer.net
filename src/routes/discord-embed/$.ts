import { isLocale, localizePath } from "@/lib/i18n";
import { translate } from "@/lib/messages";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { runHttpEffect } from "@/lib/effect-http";

export const Route = createFileRoute("/discord-embed/$")({
  server: {
    handlers: {
      GET: ({ params }) =>
        runHttpEffect(
          Effect.gen(function* () {
            const [
              { createDiscordEmbed, serializeDiscordEmbed },
              { getPageImage, source },
            ] = yield* Effect.all(
              [
                Effect.promise(() => import("@/lib/discord-embed")),
                Effect.promise(() => import("@/lib/source")),
              ],
              { concurrency: "unbounded" },
            );
            const slugs = params._splat?.split("/").filter(Boolean) ?? [];
            const [first] = slugs;
            const locale = isLocale(first) ? first : "en";
            if (locale === first) slugs.shift();
            const page = source.getPage(slugs, locale);
            if (!page) return new Response(null, { status: 404 });
            const component = createDiscordEmbed({
              title: page.data.title,
              description: `${page.data.description}\nSkinsRestorer ${page.data.version} · ${page.data.appliesTo}\n${translate(locale, "common.reviewed")} ${page.data.reviewed}`,
              url: new URL(page.url, "https://skinsrestorer.net").href,
              label: translate(locale, "common.readGuide"),
              images: [
                new URL(getPageImage(page).url, "https://skinsrestorer.net")
                  .href,
              ],
              links: [
                {
                  label: translate(locale, "common.installationGuide"),
                  url: new URL(
                    localizePath("/docs/installation", locale),
                    "https://skinsrestorer.net",
                  ).href,
                },
              ],
            });
            if (!component) return new Response(null, { status: 404 });
            const payload = serializeDiscordEmbed(component);
            if (!payload) return new Response(null, { status: 500 });
            return new Response(payload, {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=300",
              },
            });
          }),
        ),
    },
  },
});
