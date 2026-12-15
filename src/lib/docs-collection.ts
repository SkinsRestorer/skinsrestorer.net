import { Effect, Result } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { required } from "./utils";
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
const docsClient = docs.client();

const resolveContent = (path: string) =>
  required(docsClient.getPage(path), `docs content for ${path}`);

// Hydration can skip the route loader. Read the same synchronous lookup
// without starting another request for content already in this build.
export const docsContent = Atom.family((path: string) =>
  Atom.make(() => {
    const page = resolveContent(path);
    return Result.isSuccess(page)
      ? AsyncResult.success(page.success)
      : AsyncResult.fail(page.failure);
  }),
);

export const preloadDocsContent = Effect.fn("preloadDocsContent")(function* (
  path: string,
) {
  const page = yield* Effect.fromResult(resolveContent(path));
  yield* Effect.promise(() => page.preload());
});
