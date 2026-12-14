import { Effect } from "effect";
import { defineDocs } from "fumadocs-mdx/macro";
import { docsFrontmatterSchema } from "./docs-schema";
import { docsStringify } from "./docs-stringify";

// The browser runs this whole module, so keep server-only code out of it.
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: docsFrontmatterSchema,
    lastModified: true,
    postprocess: {
      includeProcessedMarkdown: docsStringify,
      extractLinkReferences: true,
    },
  },
});

/**
 * The compiled content of each page, for rendering in the browser. It has no
 * front matter, so the route loader returns that.
 */
export const docsClient = docs.client();

/**
 * Page metadata comes from the live deploy, but the MDX files ship with this
 * tab's JavaScript. A tab opened before a deploy has no file for a page added
 * or translated since then.
 */
export function hasDocsContent(path: string) {
  return docsClient.getPage(path) !== undefined;
}

/**
 * Load the page's MDX chunk, so the page renders without suspending. A chunk
 * that fails to load is a defect that keeps the import's own error.
 */
export const preloadDocsContent = Effect.fn("preloadDocsContent")(function* (
  path: string,
) {
  const page = docsClient.getPage(path);
  if (page) yield* Effect.promise(() => page.preload());
});
