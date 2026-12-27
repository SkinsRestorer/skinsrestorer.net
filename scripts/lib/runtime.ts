import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Cause,
  Console,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Runtime,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { httpClientLayer } from "../../src/lib/effect-http.ts";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class ToolError extends Schema.TaggedError<
  ToolError,
  { readonly brand: unique symbol }
>()("ToolError", {
  operation: Schema.String,
  cause: Schema.Unknown,
}) {
  override get message() {
    return `${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}
export function toolOperation<A>(
  operation: string,
  work: () => PromiseLike<A>,
) {
  return Effect.tryPromise({
    try: () => work(),
    catch: (cause) => ToolError.make({ operation, cause }),
  }).pipe(Effect.uninterruptible);
}
export const toolTry = <A>(operation: string, work: () => A) =>
  Effect.try({
    try: work,
    catch: (cause) => ToolError.make({ operation, cause }),
  });

/**
 * Platform errors keep the original Node error as their cause. Report that
 * error, so tool messages stay the same as with the Node APIs.
 */
const nodeCause = (error: PlatformError.PlatformError) =>
  error.cause instanceof Error ? error.cause : error;
/** File operations finish before an interruption, so no partial file is left. */
const fileOperation =
  (operation: string) =>
  <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
    effect.pipe(
      Effect.mapError((error) =>
        ToolError.make({ operation, cause: nodeCause(error) }),
      ),
      Effect.uninterruptible,
    );

// Node's UTF-8 decoding keeps a byte order mark, and TextDecoder drops it by default.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const makeToolFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return {
    readText: (file: string) =>
      fs.readFile(file).pipe(
        Effect.map((bytes) => utf8.decode(bytes)),
        fileOperation("read file"),
      ),
    readBytes: (file: string) =>
      fs.readFile(file).pipe(fileOperation("read file")),
    list: (directory: string) =>
      fs.readDirectoryEntries(directory).pipe(
        Effect.map((entries) =>
          entries.map((entry) => ({
            name: entry.name,
            directory: entry.type === "Directory",
          })),
        ),
        fileOperation("list directory"),
      ),
    exists: (file: string) => fs.access(file).pipe(Effect.isSuccess),
    makeTemp: (prefix: string) =>
      fs
        .makeTempDirectory({ prefix })
        .pipe(fileOperation("create temporary directory")),
    makeDirectory: (directory: string) =>
      fs
        .makeDirectory(directory, { recursive: true })
        .pipe(fileOperation("create directory")),
    writeText: (file: string, content: string) =>
      fs.writeFileString(file, content).pipe(fileOperation("write file")),
    writeBytes: (file: string, content: Uint8Array) =>
      fs.writeFile(file, content).pipe(fileOperation("write file")),
    remove: (directory: string) =>
      fs
        .remove(directory, { recursive: true, force: true })
        .pipe(fileOperation("remove directory")),
  };
});
export class ToolFiles extends Context.Service<
  ToolFiles,
  Effect.Success<typeof makeToolFiles>
>()("skinsrestorer.net/scripts/lib/runtime/ToolFiles") {}

/** Node implementations of the platform services the scripts use. */
const nodePlatformLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
);
/** Tool files with the Node platform services they and child processes use. */
export const toolFilesLayer = Layer.effect(ToolFiles, makeToolFiles).pipe(
  Layer.provideMerge(nodePlatformLayer),
);
export type ToolServices = Layer.Success<typeof toolFilesLayer>;

export const walkFiles = Effect.fn("Docs.walkFiles")(function* (
  directory: string,
): Effect.fn.Return<string[], ToolError, ToolFiles | Path.Path> {
  const files = yield* ToolFiles;
  const path = yield* Path.Path;
  const entries = yield* files.list(directory);
  const children = yield* Effect.forEach(
    entries,
    (entry) =>
      entry.directory
        ? walkFiles(path.join(directory, entry.name))
        : Effect.succeed([path.join(directory, entry.name)]),
    { concurrency: 4 },
  );
  return children.flat();
});

export function withTemporaryDirectory<A, E, R>(
  prefix: string,
  use: (directory: string) => Effect.Effect<A, E, R>,
) {
  return ToolFiles.pipe(
    Effect.flatMap((files) =>
      Effect.acquireUseRelease(files.makeTemp(prefix), use, files.remove),
    ),
  );
}

/**
 * Run a compiler with the terminal's stdio and give its exit code. An
 * interrupted compiler is killed and reaped before its temporary files are
 * removed. On Windows the spawner stops the whole process tree, so a killed
 * `cmd.exe` does not leave the JVM it started running.
 */
export const runChild = Effect.fn("Docs.runChild")(
  function* (command: string, args: string[], cwd: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        // Stay in the terminal's process group, as Node's spawn does.
        detached: false,
        windowsHide: false,
        killSignal: "SIGKILL",
      }),
    );
    const status = yield* handle.exitStatus;
    return status._tag === "Exited" ? status.code : 1;
  },
  Effect.mapError((error) =>
    ToolError.make({
      operation:
        error.reason._tag === "BadArgument" ? "start compiler" : "run compiler",
      cause: nodeCause(error),
    }),
  ),
  Effect.scoped,
);

const interruptSignals = ["SIGINT", "SIGTERM"] as const;
const signalExitCodes = { SIGINT: 130, SIGTERM: 143 } as const;

type InterruptSignal = (typeof interruptSignals)[number];

/** Report a failed check through the exit code without failing the program. */
export const failExitCode = Effect.sync(() => {
  process.exitCode = 1;
});

/**
 * SIGINT and SIGTERM interrupt the main fiber, and a second signal exits
 * immediately. The exit code reports the first signal once the program's
 * finalizers have finished.
 */
function runToolMain<E>(program: Effect.Effect<void, E>) {
  let received: InterruptSignal | undefined;
  const handlers: (() => void)[] = [];
  const interrupted = Effect.callback<never>((resume) => {
    const subscribe = (signal: InterruptSignal) => {
      const handler = () => {
        if (received) {
          for (const remove of handlers) remove();
          process.kill(process.pid, signal);
          return;
        }
        received = signal;
        resume(Effect.interrupt);
      };
      process.on(signal, handler);
      handlers.push(() => {
        process.off(signal, handler);
      });
    };
    for (const signal of interruptSignals) subscribe(signal);
  });
  const start = Runtime.makeRunMain(({ fiber }) => {
    fiber.addObserver((exit) => {
      for (const remove of handlers) remove();
      if (Exit.isSuccess(exit)) return;
      process.exitCode =
        received && Cause.hasInterruptsOnly(exit.cause)
          ? signalExitCodes[received]
          : 1;
    });
  });
  const main = program.pipe(Effect.raceFirst(interrupted));
  start(main, {
    disableErrorReporting: true,
  });
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Run a script's main program and report its value. Interruption waits for
 * the program's finalizers, so temporary directories and child processes are
 * cleaned up before the process exits.
 */
export function runTool<A, E>(
  program: Effect.Effect<
    A,
    E,
    ToolServices | HttpClient.HttpClient | Digest.Digest
  >,
  report: (value: A) => Effect.Effect<void>,
) {
  runToolMain(
    program.pipe(
      Effect.flatMap(report),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : cause.pipe(Cause.squash, errorText, Console.error),
      ),
      Effect.provide([toolFilesLayer, httpClientLayer, Digest.layerWebCrypto]),
    ),
  );
}
