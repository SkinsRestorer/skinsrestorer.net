import assert from "node:assert/strict";
import { Effect, Fiber, Path, Schedule, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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
const readChildText = Effect.fn("readChildText")(function* (directory: string) {
  const files = yield* ToolFiles;
  const path = yield* Path.Path;
  return yield* files.readText(path.join(directory, "ready")).pipe(
    Effect.filterOrFail(
      (text) => text !== "",
      () =>
        ToolError.make({
          operation: "read ready file",
          cause: "The ready file is still empty",
        }),
    ),
    Effect.retry(Schedule.spaced(20)),
    Effect.timeout(childStartLimit),
    Effect.mapError((cause) =>
      ToolError.make({ operation: "Child did not start", cause }),
    ),
  );
});

/** Check that a path no longer exists. */
const assertRemoved = Effect.fn("assertRemoved")(function* (target: string) {
  const files = yield* ToolFiles;
  const exists = yield* files.exists(target);
  assert.equal(exists, false);
});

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
            const path = yield* Path.Path;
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
          const pid = yield* Effect.map(readChildText(value), Number);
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

// A file URL has no quotes or backslashes, so it fits in a string literal on every platform.
const runtimeModule = new URL("runtime.ts", import.meta.url).href;
const toolScript = `
import { Console, Effect } from "effect";
import { runTool, ToolError, ToolFiles, withTemporaryDirectory } from "${runtimeModule}";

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

const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText, Stream.mkString);

/** Run the tool fixture and collect its output and exit code. */
const runToolScript = Effect.fn("runToolScript")(function* (
  directory: string,
  mode: string,
  onStart: (
    handle: ChildProcessSpawner.ChildProcessHandle,
  ) => Effect.Effect<void, ToolError, ToolFiles | Path.Path> = () =>
    Effect.void,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [path.join(directory, "tool.ts"), mode],
      { cwd: directory },
    ),
  );
  const [stdout, stderr, status] = yield* Effect.all(
    [
      text(handle.stdout),
      text(handle.stderr),
      handle.exitStatus,
      onStart(handle),
    ],
    { concurrency: "unbounded" },
  );
  return {
    code: status._tag === "Exited" ? status.code : null,
    stdout,
    stderr,
  };
}, Effect.scoped);

effectTest(
  "tools report values, failures and signal interruption through the exit code",
  () =>
    withTemporaryDirectory("sr-effect-runner-", (directory) =>
      Effect.gen(function* () {
        const files = yield* ToolFiles;
        const path = yield* Path.Path;
        yield* files.writeText(path.join(directory, "tool.ts"), toolScript);

        const success = yield* runToolScript(directory, "success");
        assert.deepEqual([success.code, success.stdout], [0, "done\n"]);

        const failure = yield* runToolScript(directory, "failure");
        assert.deepEqual(
          [failure.code, failure.stdout, failure.stderr],
          [1, "", "example: example failure\n"],
        );

        const interrupted = yield* runToolScript(
          directory,
          "interrupt",
          (handle) =>
            readChildText(directory).pipe(
              Effect.andThen(handle.kill({ killSignal: "SIGINT" })),
              Effect.mapError((cause) =>
                ToolError.make({ operation: "interrupt child", cause }),
              ),
            ),
        );
        assert.deepEqual([interrupted.code, interrupted.stdout], [130, ""]);
        const toolDirectory = yield* readChildText(directory);
        yield* assertRemoved(toolDirectory);
      }),
    ),
  { ...childTestTimeout, layer: toolFilesLayer },
);
