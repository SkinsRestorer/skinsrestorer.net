import { Config, Effect, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { docsFunctionId, staticDocsMetadata } from "./scripts/static-docs.ts";
import { toolFilesLayer, walkFiles } from "./scripts/lib/runtime.ts";
import {
  docFileInfo,
  locales,
  localizePath,
  splitLocalePath,
} from "./src/lib/i18n.ts";
import { cloudflare } from "@cloudflare/vite-plugin";
import posthog from "@posthog/rollup-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import mdx from "fumadocs-mdx/vite";
import { defineConfig } from "vite";
import { localizedSitePages } from "./src/lib/site-pages.ts";
import { securityHeaders } from "./src/lib/security-headers.ts";
import * as MdxConfig from "./source.config.ts";

const docsPrerenderPages = Effect.gen(function* () {
  const path = yield* Path.Path;
  const directory = path.resolve("content/docs");
  const files = yield* walkFiles(directory);
  const paths = new Set(
    files
      .filter((file) => /\.mdx?$/u.test(path.basename(file)))
      .map((file) => docFileInfo(path.relative(directory, file)).path),
  );
  return [...paths].flatMap((page) =>
    locales.map((locale) => ({ path: localizePath(page, locale) })),
  );
});

/** The commit that source maps are uploaded for. */
const releaseVersion = Config.String("GITHUB_SHA").pipe(
  Config.option,
  Effect.flatMap(
    Option.match({
      onSome: Effect.succeed,
      onNone: () =>
        ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.flatMap((spawner) =>
            spawner.string(ChildProcess.make("git", ["rev-parse", "HEAD"])),
          ),
          Effect.map((sha) => sha.trim()),
        ),
    }),
  ),
);

/** The PostHog key and release for source map uploads, only in builds. */
const posthogUpload = (command: string) =>
  command === "build"
    ? Config.String("POSTHOG_PERSONAL_API_KEY").pipe(
        Config.option,
        Effect.map(Option.filter((key) => key !== "")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: (personalApiKey) =>
              releaseVersion.pipe(
                Effect.map((version) =>
                  Option.some({ personalApiKey, version }),
                ),
              ),
          }),
        ),
      )
    : Effect.succeedNone;

// One search index and one navigation tree per locale, as static files.
const staticApiPaths = locales.flatMap((locale) => [
  `/api/search/${locale}`,
  `/api/docs-tree/${locale}`,
]);

export default defineConfig(async ({ command }) => {
  const [docsPages, upload] = await Effect.runPromise(
    Effect.all([docsPrerenderPages, posthogUpload(command)], {
      concurrency: 2,
    }).pipe(Effect.provide(toolFilesLayer)),
  );
  return {
    server: { port: 3000, headers: securityHeaders },
    preview: { port: 3000, headers: securityHeaders },
    resolve: { tsconfigPaths: true },
    // Hashed build output gets its own directory, so `_headers` can cache it
    // as immutable without touching unhashed files in public/assets.
    build: { sourcemap: true, assetsDir: "_build" },
    environments: { ssr: { build: { sourcemap: true } } },
    plugins: [
      mdx(MdxConfig),
      cloudflare({ viteEnvironment: { name: "ssr" } }),
      tailwindcss(),
      tanstackStart({
        serverFns: { generateFunctionId: docsFunctionId },
        pages: [
          ...docsPages,
          ...localizedSitePages.map((path) => ({ path })),
          ...staticApiPaths.map((path) => ({
            path,
            prerender: { enabled: true, outputPath: path },
            sitemap: { exclude: true },
          })),
        ],
        prerender: {
          enabled: true,
          crawlLinks: true,
          autoSubfolderIndex: false,
          failOnError: true,
          concurrency: 4,
          filter: ({ path }) =>
            staticApiPaths.includes(path) ||
            (!/[?#]/u.test(path) &&
              (localizedSitePages.includes(path) ||
                ((splitLocalePath(path).path === "/docs" ||
                  splitLocalePath(path).path.startsWith("/docs/")) &&
                  !path.includes(".")))),
        },
      }),
      staticDocsMetadata(),
      react(),
      ...(Option.isSome(upload)
        ? [
            {
              ...posthog({
                personalApiKey: upload.value.personalApiKey,
                projectId: "101544",
                host: "https://eu.posthog.com",
                sourcemaps: {
                  enabled: true,
                  releaseName: "skinsrestorer.net",
                  releaseVersion: upload.value.version,
                  deleteAfterUpload: true,
                },
              }),
              applyToEnvironment: (environment: { name: string }) =>
                environment.name === "client",
            },
          ]
        : []),
    ],
  };
});
