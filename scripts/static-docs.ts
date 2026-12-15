import { splitLocalePath } from "../src/lib/i18n.ts";
import { Console, Effect, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClientRequest } from "effect/http";
import { fromCrossJSON, toJSONAsync, type SerovalNode } from "seroval";
import { type Plugin, preview } from "vite";
import { readHttpText, runHttpEffect } from "../src/lib/effect-http.ts";
import {
  ToolError,
  ToolFiles,
  toolFilesLayer,
  walkFiles,
} from "./lib/runtime.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const docsMetadataFunctionId = "docs-metadata";

// Server function responses are seroval nodes. fromCrossJSON validates the
// node tree, so this only checks that the JSON holds a tagged node.
const decodeSerovalJson = Schema.decodeUnknownEffect(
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

/** Request one page's metadata through the preview and encode its cache file. */
const snapshotPage = Effect.fn("Docs.snapshotPage")(function* (
  origin: string,
  output: string,
  page: string,
) {
  const { join } = yield* Path.Path;
  const fail = (cause: unknown) =>
    ToolError.make({ operation: `snapshot docs metadata for ${page}`, cause });
  const { path: absolute, locale } = splitLocalePath(
    `/${page.slice(0, -".html".length)}`,
  );
  const path = absolute.slice(1);
  const slugs = yield* Effect.try({
    try: () =>
      path === "docs"
        ? []
        : path
            .slice("docs/".length)
            .split("/")
            .map((part) => decodeURIComponent(part)),
    catch: fail,
  });
  const data = [locale, ...slugs];
  const payload = yield* Effect.tryPromise({
    try: () => toJSONAsync({ data }),
    catch: fail,
  });
  const url = new URL(`/_serverFn/${docsMetadataFunctionId}`, origin);
  const encodedPayload = yield* encodeJson(payload).pipe(Effect.mapError(fail));
  url.searchParams.set("payload", encodedPayload);
  const result = yield* readHttpText(
    HttpClientRequest.get(url.href, {
      headers: {
        "x-tsr-serverfn": "true",
        accept: "application/json",
        origin: new URL(origin).origin,
        "sec-fetch-site": "same-origin",
      },
    }),
    { timeoutMs: 30_000, maxBytes: 32 * 1024 * 1024 },
  ).pipe(Effect.mapError(fail));
  if (!result.ok)
    return yield* fail(
      new Error(`Metadata request failed for /${path}: ${result.status}`),
    );
  const node = yield* decodeSerovalJson(result.text).pipe(
    Effect.mapError(fail),
  );
  const response = yield* Effect.try({
    try: () => fromCrossJSON(node, {}),
    catch: fail,
  });
  if (
    !response ||
    typeof response !== "object" ||
    ("error" in response && response.error !== undefined) ||
    !("result" in response) ||
    !response.result
  ) {
    return yield* fail(new Error(`Cannot snapshot docs metadata for /${path}`));
  }
  // Match the private cache key of the pinned staticFunctionMiddleware.
  // Slugs are string arrays, so no object-key sorting is needed.
  // test:site requests the URL the library's client builds.
  const hash = (yield* encodeJson(data).pipe(Effect.mapError(fail)))
    .replaceAll(/[/\\?%*:|"<>]/gu, "-")
    .replaceAll(/\s+/gu, "_");
  const digest = yield* Digest.Digest;
  const key = yield* digest.digestHex(
    Digest.sha1,
    new TextEncoder().encode(`${docsMetadataFunctionId}__${hash}`),
  );
  const serialized = yield* Effect.tryPromise({
    try: () => toJSONAsync(response),
    catch: fail,
  });
  const json = yield* encodeJson(serialized).pipe(Effect.mapError(fail));
  return {
    destination: join(output, "__tsr/staticServerFnCache", `${key}.json`),
    json,
  };
});

const snapshotDocsMetadata = Effect.fn("Docs.snapshotMetadata")(function* (
  configFile: string | undefined,
  output: string,
) {
  const tools = yield* ToolFiles;
  const { dirname, relative } = yield* Path.Path;
  yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        preview({
          ...(configFile === undefined ? {} : { configFile }),
          preview: { port: 0, open: false },
        }),
      catch: (cause) =>
        ToolError.make({ operation: "start metadata preview", cause }),
    }),
    (server) =>
      Effect.gen(function* () {
        const origin = server.resolvedUrls?.local[0];
        if (!origin)
          return yield* ToolError.make({
            operation: "start metadata preview",
            cause: new Error("Metadata preview URL is unavailable"),
          });
        const files = yield* walkFiles(output);
        const pages = files
          .map((file) => relative(output, file).replaceAll("\\", "/"))
          .filter((file) =>
            /^(?:(?:ru|es|pt-BR)\/)?docs(?:\/.*)?\.html$/u.test(file),
          )
          .toSorted();
        if (pages.length === 0)
          return yield* ToolError.make({
            operation: "find documentation pages",
            cause: new Error("No prerendered documentation pages found"),
          });
        yield* Effect.forEach(
          pages,
          (page) =>
            Effect.gen(function* () {
              const snapshot = yield* snapshotPage(origin, output, page);
              yield* tools.makeDirectory(dirname(snapshot.destination));
              yield* tools.writeText(snapshot.destination, snapshot.json);
            }),
          { concurrency: 4 },
        );
        return yield* Console.info(
          `[static-docs] Wrote ${pages.length} metadata snapshots`,
        );
      }),
    (server) => Effect.promise(() => server.close()),
  );
});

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
      handler(builder) {
        const output = builder.environments["client"]?.config.build.outDir;
        // Vite awaits this hook, so the build is the runtime boundary.
        return runHttpEffect(
          (output
            ? snapshotDocsMetadata(builder.config.configFile, output)
            : Effect.fail(
                ToolError.make({
                  operation: "snapshot docs metadata",
                  cause: new Error("Client build output is unavailable"),
                }),
              )
          ).pipe(Effect.provide([Digest.layerWebCrypto, toolFilesLayer])),
        );
      },
    },
  };
}
