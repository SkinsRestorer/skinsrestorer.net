import { defineConfig } from "fumadocs-mdx/config";
import { remarkDocsStringify } from "./src/lib/docs-stringify.ts";
import { remarkDocsTableHeaders } from "./src/lib/docs-table-headers.ts";

export default defineConfig({
  mdxOptions: {
    remarkPlugins: (plugins) => [
      remarkDocsTableHeaders,
      remarkDocsStringify,
      ...plugins,
    ],
    remarkStructureOptions: {
      types: (node) =>
        ["heading", "paragraph", "blockquote", "mdxJsxFlowElement"].includes(
          node.type,
        ) ||
        (node.type === "tableRow" && !node.data?.docsTableHeader),
      mdxTypes: (node) => node.name === "Card",
    },
    rehypeCodeOptions: {
      themes: {
        light: "github-light",
        dark: "github-dark",
      },
      inline: "tailing-curly-colon",
    },
  },
});
