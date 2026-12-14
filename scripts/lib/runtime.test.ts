import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import {
  runChild,
  ToolError,
  ToolFiles,
  toolFilesLayer,
  walkFiles,
  withTemporaryDirectory,
} from "./runtime";
import { effectTest } from "@/tests/effect-test";

// Child processes can take seconds to start on a busy machine. These limits
// leave room for that and still fail a real hang well before CI times out.
const childStartLimit = 20_000;
const childTestTimeout = { timeout: 30_000 };

/** Wait for the test child to write `ready`. */
async function readChildText(directory: string) {
  for (let waited = 0; waited < childStartLimit; waited += 20) {
    const current = await readFile(path.join(directory, "ready"), "utf8").catch(
      () => null,
    );
    if (current) return current;
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error("Child did not start");
}

/** Check that a path no longer exists. */
const assertRemoved = (target: string) =>
  Effect.promise(() => assert.rejects(access(target)));

effectTest(
  "temporary directories are removed after successful and failed programs",
  () =>
    Effect.gen(function* () {
      for (const fail of [false, true]) {
        let directory = "";
        const program = withTemporaryDirectory("sr-effect-test-", (value) =>
          Effect.gen(function* () {
            directory = value;
            const files = yield* ToolFiles;
            yield* files.makeDirectory(path.join(value, "nested"));
            yield* files.writeText(
              path.join(value, "nested", "example.txt"),
              "example",
            );
            const walked = yield* walkFiles(value);
            assert.equal(walked.length, 1);
            return yield* fail
              ? ToolError.make({
                  operation: "example",
                  cause: new Error("example failure"),
                })
              : Effect.void;
          }),
        );
        if (fail) {
          const error = yield* Effect.flip(program);
          assert.match(String(error), /example failure/u);
        } else yield* program;
        yield* assertRemoved(directory);
      }
    }),
  { layer: toolFilesLayer },
);

effectTest(
  "interrupted child processes are reaped before temporary directory cleanup",
  () =>
    Effect.gen(function* () {
      let directory = "";
      yield* withTemporaryDirectory("sr-effect-child-", (value) =>
        Effect.gen(function* () {
          directory = value;
          const program = runChild(
            process.execPath,
            [
              "-e",
              "require('node:fs').writeFileSync('ready', String(process.pid)); setInterval(() => {}, 1000)",
            ],
            value,
          );
          const child = yield* Effect.forkChild(program);
          const pid = yield* Effect.promise(() =>
            readChildText(value).then(Number),
          );
          yield* Fiber.interrupt(child);
          assert.throws(() => process.kill(pid, 0));
        }),
      );
      yield* assertRemoved(directory);
    }),
  { ...childTestTimeout, layer: toolFilesLayer },
);

effectTest(
  "compiler exit status and missing-command errors remain observable",
  () =>
    withTemporaryDirectory("sr-effect-exit-", (directory) =>
      Effect.gen(function* () {
        const exitCode = yield* runChild(
          process.execPath,
          ["-e", "process.exit(3)"],
          directory,
        );
        assert.equal(exitCode, 3);
        const outcome = yield* Effect.result(
          runChild("sr-missing-test-compiler", [], directory),
        );
        assert.equal(outcome._tag, "Failure");
      }),
    ),
  { ...childTestTimeout, layer: toolFilesLayer },
);

const toolScript = `
import { Console, Effect } from "effect";
import { runTool, ToolError, ToolFiles, withTemporaryDirectory } from ${JSON.stringify(path.join(import.meta.dirname, "runtime.ts"))};

const mode = process.argv[2];
if (mode === "success") runTool(Effect.succeed("done"), (value) => Console.log(value));
if (mode === "failure")
  runTool(
    ToolError.make({ operation: "example", cause: new Error("example failure") }),
    () => Console.log("unreachable"),
  );
if (mode === "interrupt")
  runTool(
    withTemporaryDirectory("sr-effect-tool-", (directory) =>
      Effect.gen(function* () {
        const files = yield* ToolFiles;
        yield* files.writeText("ready", directory);
        return yield* Effect.never;
      }),
    ),
    () => Console.log("unreachable"),
  );
`;

/** Run the tool fixture and collect its output and exit code. */
function runToolScript(
  directory: string,
  mode: string,
  onStart?: (child: ChildProcess) => void,
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(directory, "tool.ts"), mode],
        { cwd: directory },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        resolve({ code, stdout, stderr });
      });
      onStart?.(child);
    },
  );
}

test(
  "tools report values, failures and signal interruption through the exit code",
  childTestTimeout,
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sr-effect-runner-"));
    try {
      await writeFile(path.join(directory, "tool.ts"), toolScript);

      const success = await runToolScript(directory, "success");
      assert.deepEqual([success.code, success.stdout], [0, "done\n"]);

      const failure = await runToolScript(directory, "failure");
      assert.deepEqual(
        [failure.code, failure.stdout, failure.stderr],
        [1, "", "example: example failure\n"],
      );

      const interrupted = await runToolScript(
        directory,
        "interrupt",
        (child) => {
          void readChildText(directory).then(() => child.kill("SIGINT"));
        },
      );
      assert.deepEqual([interrupted.code, interrupted.stdout], [130, ""]);
      await assert.rejects(access(await readChildText(directory)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
