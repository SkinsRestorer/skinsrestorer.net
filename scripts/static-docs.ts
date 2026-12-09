import { splitLocalePath } from "../src/lib/i18n.ts";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { Console, Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { fromCrossJSON, toJSONAsync, type SerovalNode } from "seroval";
import { type Plugin, preview } from "vite";
import { readHttpText, runHttpEffect } from "../src/lib/effect-http.ts";
import { nodeFiles, ToolError, ToolFiles, walkFiles } from "./lib/runtime.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const docsMetadataFunctionId = "docs-metadata";

// Server function responses are seroval nodes. fromCrossJSON validates the
// node tree, so this only checks that the JSON holds a tagged node.
const decodeSerovalJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.declare(
      (input): input is SerovalNode =>
        typeof input === "object" &&
        input !== null &&
        "t" in input &&
        typeof input.t === "number",
    ),
  ),
);

export function docsFunctionId(options: {
  filename: string;
  functionName: string;
}): typeof docsMetadataFunctionId | undefined {
  if (
    options.filename
      .replaceAll("\\", "/")
      .endsWith("/routes/{-$lang}/docs/$.tsx") &&
    options.functionName === "serverLoader_createServerFn_handler"
  ) {
    return docsMetadataFunctionId;
  }
  return undefined;
}

// Cloudflare prerenders in an isolated Worker, where TanStack's middleware cannot
// write to the host filesystem. Snapshot its public RPC through a local preview
// after prerendering, using the same Seroval JSON format as TanStack's static middleware.
export function staticDocsMetadata(): Plugin {
  return {
    name: "static-docs-metadata",
    enforce: "post",
    apply: "build",
    buildApp: {
      order: "post",
      async handler(builder) {
        const output = builder.environments["client"]?.config.build.outDir;
        if (!output) throw new Error("Client build output is unavailable");
        await Effect.runPromise(
          Effect.acquireUseRelease(
            Effect.tryPromise({
              try: () =>
                preview({
                  ...(builder.config.configFile === undefined
                    ? {}
                    : { configFile: builder.config.configFile }),
                  preview: { port: 0, open: false },
                }),
              catch: (cause) =>
                ToolError.make({ operation: "start metadata preview", cause }),
            }),
            (server) =>
              Effect.gen(function* () {
                const origin = server.resolvedUrls?.local[0];
                if (!origin)
                  throw new Error("Metadata preview URL is unavailable");
                const files = yield* walkFiles(output).pipe(
                  Effect.provideService(ToolFiles, nodeFiles),
                );
                const pages = files
                  .map((file) => relative(output, file).replaceAll("\\", "/"))
                  .filter((file) =>
                    /^(?:(?:ru|es|pt-BR)\/)?docs(?:\/.*)?\.html$/u.test(file),
                  )
                  .toSorted();
                if (pages.length === 0)
                  throw new Error("No prerendered documentation pages found");
                yield* Effect.forEach(
                  pages,
                  (page) =>
                    Effect.gen(function* () {
                      const snapshot = yield* Effect.tryPromise({
                        try: async () => {
                          const { path: absolute, locale } = splitLocalePath(
                            `/${page.slice(0, -".html".length)}`,
                          );
                          const path = absolute.slice(1);
                          const slugs =
                            path === "docs"
                              ? []
                              : path
                                  .slice("docs/".length)
                                  .split("/")
                                  .map((part) => decodeURIComponent(part));
                          const data = [locale, ...slugs];
                          const payload = await toJSONAsync({ data });
                          const url = new URL(
                            `/_serverFn/${docsMetadataFunctionId}`,
                            origin,
                          );
                          url.searchParams.set("payload", encodeJson(payload));
                          const result = await runHttpEffect(
                            readHttpText(
                              HttpClientRequest.get(url.href, {
                                headers: {
                                  "x-tsr-serverfn": "true",
                                  accept: "application/json",
                                  origin: new URL(origin).origin,
                                  "sec-fetch-site": "same-origin",
                                },
                              }),
                              { timeoutMs: 30_000, maxBytes: 32 * 1024 * 1024 },
                            ),
                          );
                          if (!result.ok)
                            throw new Error(
                              `Metadata request failed for /${path}: ${result.status}`,
                            );
                          const response = fromCrossJSON(
                            decodeSerovalJson(result.text),
                            {},
                          );
                          if (
                            !response ||
                            typeof response !== "object" ||
                            ("error" in response &&
                              response.error !== undefined) ||
                            !("result" in response) ||
                            !response.result
                          ) {
                            throw new Error(
                              `Cannot snapshot docs metadata for /${path}`,
                            );
                          }
                          // Match the private cache key of the pinned staticFunctionMiddleware.
                          // Slugs are string arrays, so no object-key sorting is needed.
                          // test:site requests the URL the library's client builds.
                          const hash = encodeJson(data)
                            .replaceAll(/[/\\?%*:|"<>]/gu, "-")
                            .replaceAll(/\s+/gu, "_");
                          const key = createHash("sha1")
                            .update(`${docsMetadataFunctionId}__${hash}`)
                            .digest("hex");
                          const destination = join(
                            output,
                            "__tsr/staticServerFnCache",
                            `${key}.json`,
                          );
                          const json = encodeJson(await toJSONAsync(response));
                          return { destination, json };
                        },
                        catch: (cause) =>
                          ToolError.make({
                            operation: `snapshot docs metadata for ${page}`,
                            cause,
                          }),
                      });
                      yield* nodeFiles.makeDirectory(
                        dirname(snapshot.destination),
                      );
                      yield* nodeFiles.writeText(
                        snapshot.destination,
                        snapshot.json,
                      );
                    }),
                  { concurrency: 4 },
                );
                yield* Console.info(
                  `[static-docs] Wrote ${pages.length} metadata snapshots`,
                );
              }),
            (server) => Effect.promise(() => server.close()),
          ),
        );
      },
    },
  };
}
