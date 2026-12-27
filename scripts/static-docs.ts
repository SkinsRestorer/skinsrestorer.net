import { Effect, Path } from "effect";
import {
  docFileInfo,
  docsMetadataUrl,
  locales,
  localizePath,
} from "../src/lib/i18n.ts";
import { walkFiles } from "./lib/runtime.ts";

/** Each translated URL has an HTML page and a separate JSON file for navigation. */
export const docsPrerenderPages = Effect.gen(function* () {
  const path = yield* Path.Path;
  const directory = path.resolve("content/docs");
  const files = yield* walkFiles(directory);
  const pages = new Map<string, string[]>();
  for (const file of files) {
    if (!/\.mdx?$/u.test(file)) continue;
    const entry = docFileInfo(path.relative(directory, file));
    pages.set(entry.path, entry.slugs);
  }
  return [...pages].flatMap(([page, slugs]) =>
    locales.map((locale) => ({
      path: localizePath(page, locale),
      metadata: docsMetadataUrl(locale, slugs),
    })),
  );
});
