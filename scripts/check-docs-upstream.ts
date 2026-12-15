import { Console, Effect, Record, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClientRequest } from "effect/http";
import release from "../documentation/verified-release.json";
import { readHttpText } from "../src/lib/effect-http";
import { failExitCode, runTool, ToolError } from "./lib/runtime";

const treeSchema = Schema.fromJsonString(
  Schema.Struct({
    truncated: Schema.Boolean,
    tree: Schema.Array(
      Schema.Struct({ path: Schema.String, type: Schema.String }),
    ),
  }),
);
const treeError = (cause: unknown) =>
  ToolError.make({ operation: "read upstream source tree", cause });
const headers = { "User-Agent": "SkinsRestorer-Documentation-Check" };

/** Changed upstream declarations still require semantic review. */
export const checkDocsUpstream = Effect.fn("Docs.checkUpstream")(function* (
  version: string = release.version,
) {
  if (!/^\d+\.\d+\.\d+$/u.test(version))
    return yield* ToolError.make({
      operation: "validate release version",
      cause: new Error("Pass a release version, such as 15.12.6"),
    });
  const treeResponse = yield* readHttpText(
    HttpClientRequest.get(
      `https://api.github.com/repos/SkinsRestorer/SkinsRestorer/git/trees/${version}?recursive=1`,
      { headers },
    ),
    { maxBytes: 8 * 1024 * 1024 },
  );
  if (!treeResponse.ok)
    return yield* treeError(
      new Error(`${treeResponse.status} while reading the source tree`),
    );
  const tree = yield* Schema.decodeEffect(treeSchema)(treeResponse.text).pipe(
    Effect.mapError(treeError),
  );
  if (tree.truncated)
    return yield* treeError(
      new Error("GitHub returned an incomplete source tree"),
    );
  const digest = yield* Digest.Digest;
  const known = new Set<string>(Record.keys(release.sources));
  const changed = tree.tree
    .filter(
      (item) =>
        item.type === "blob" &&
        item.path.startsWith(
          "shared/src/main/java/net/skinsrestorer/shared/config/",
        ) &&
        item.path.endsWith("Config.java") &&
        !known.has(item.path),
    )
    .map((item) => `${item.path}: new configuration source`);
  const results = yield* Effect.forEach(
    Record.toEntries(release.sources),
    ([file, expected]) =>
      Effect.gen(function* () {
        const response = yield* readHttpText(
          HttpClientRequest.get(
            `https://raw.githubusercontent.com/SkinsRestorer/SkinsRestorer/${version}/${file}`,
            { headers },
          ),
        );
        if (!response.ok)
          return yield* ToolError.make({
            operation: "read upstream source",
            cause: new Error(`${response.status} while reading ${file}`),
          });
        const hash = yield* digest.digestHex(
          Digest.sha256,
          new TextEncoder().encode(response.text),
        );
        return hash === expected
          ? []
          : [`${file}: changed since ${release.version}`];
      }),
    { concurrency: 4 },
  );
  return {
    changed: [...changed, ...results.flat()],
    count: known.size,
    version,
  };
});
if (import.meta.main)
  runTool(checkDocsUpstream(process.argv[2]), ({ changed, count, version }) =>
    changed.length > 0
      ? Console.error(changed.join("\n")).pipe(
          Effect.andThen(
            Console.error(
              "Review these declarations and update the inventory and affected pages together.",
            ),
          ),
          Effect.andThen(failExitCode),
        )
      : Console.log(
          `Verified ${count} source files against release ${version}.`,
        ),
  );
