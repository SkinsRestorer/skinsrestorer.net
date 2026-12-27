import { Console, Effect, Path } from "effect";
import {
  runChild,
  runTool,
  ToolError,
  ToolFiles,
  withTemporaryDirectory,
} from "./lib/runtime";

const mavenArgs = ["--batch-mode", "--no-transfer-progress", "package"];
// Windows installs Maven as mvn.cmd, which Node can only start through cmd.exe.
const mavenCommand: [string, string[]] =
  process.platform === "win32"
    ? ["cmd.exe", ["/d", "/s", "/c", "mvn.cmd", ...mavenArgs]]
    : ["mvn", mavenArgs];

/** Compile exactly the complete files readers copy, against published APIs. */
export const checkJavaExample = Effect.fn("Docs.checkJavaExample")(
  function* () {
    const files = yield* ToolFiles;
    const path = yield* Path.Path;
    const source = yield* files.readText(
      "content/docs/development/first-plugin.mdx",
    );
    return yield* withTemporaryDirectory("sr-docs-java-", (directory) =>
      Effect.gen(function* () {
        const expected = new Set([
          "pom.xml",
          "src/main/resources/plugin.yml",
          "src/main/java/example/ExampleSkinPlugin.java",
        ]);
        for (const match of source.matchAll(
          /```(?:xml|yaml|java) title="([^"]+)"\r?\n([\s\S]*?)\r?\n```/gu,
        )) {
          const [, name = "", contents = ""] = match;
          if (!expected.delete(name))
            return yield* ToolError.make({
              operation: "validate example files",
              cause: new Error(`Unexpected or duplicate example file: ${name}`),
            });
          const file = path.join(directory, name);
          yield* files.makeDirectory(path.dirname(file));
          yield* files.writeText(file, contents);
        }
        if (expected.size > 0)
          return yield* ToolError.make({
            operation: "validate example files",
            cause: new Error(
              `Missing example files: ${[...expected].join(", ")}`,
            ),
          });
        const status = yield* runChild(...mavenCommand, directory);
        return yield* status === 0
          ? Effect.void
          : Effect.fail(
              ToolError.make({
                operation: "compile Java example",
                cause: new Error(
                  `Java example build failed with exit code ${status}. Run mvn -version to check that Maven uses JDK 25 or newer.`,
                ),
              }),
            );
      }),
    );
  },
);
if (import.meta.main)
  runTool(checkJavaExample(), () =>
    Console.log(
      "Compiled and packaged the documentation's complete Java example.",
    ),
  );
