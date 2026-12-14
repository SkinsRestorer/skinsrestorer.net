import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Cause,
  Console,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Runtime,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import { httpClientLayer } from "../../src/lib/effect-http";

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

export const nodeFiles = {
  readText: (file: string | URL) =>
    toolOperation("read file", () => readFile(file, "utf8")),
  readBytes: (file: string | URL) =>
    toolOperation("read file", () => readFile(file)),
  list: (directory: string) =>
    toolOperation("list directory", () =>
      readdir(directory, { withFileTypes: true }),
    ).pipe(
      Effect.map((entries) =>
        entries.map((entry) => ({
          name: entry.name,
          directory: entry.isDirectory(),
        })),
      ),
    ),
  exists: (file: string) =>
    Effect.tryPromise({
      try: () => access(file),
      catch: (cause) => ToolError.make({ operation: "check file", cause }),
    }).pipe(Effect.isSuccess),
  makeTemp: (prefix: string) =>
    toolOperation("create temporary directory", () =>
      mkdtemp(path.join(tmpdir(), prefix)),
    ),
  makeDirectory: (directory: string) =>
    toolOperation("create directory", () =>
      mkdir(directory, { recursive: true }),
    ),
  writeText: (file: string, content: string) =>
    toolOperation("write file", () => writeFile(file, content)),
  writeBytes: (file: string, content: Uint8Array) =>
    toolOperation("write file", () => writeFile(file, content)),
  remove: (directory: string) =>
    toolOperation("remove directory", () =>
      rm(directory, { recursive: true, force: true }),
    ),
};
export class ToolFiles extends Context.Service<ToolFiles, typeof nodeFiles>()(
  "skinsrestorer.net/scripts/lib/runtime/ToolFiles",
) {}
export const toolFilesLayer = Layer.succeed(ToolFiles, nodeFiles);

export const walkFiles = Effect.fn("Docs.walkFiles")(function* (
  directory: string,
): Effect.fn.Return<string[], ToolError, ToolFiles> {
  const files = yield* ToolFiles;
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
  return Effect.flatMap(ToolFiles, (files) =>
    Effect.acquireUseRelease(files.makeTemp(prefix), use, files.remove),
  );
}

/**
 * Windows does not kill grandchildren with their parent, so a killed
 * `cmd.exe` would leave the JVM it started running.
 */
function killTree(pid: number | undefined, kill: () => void) {
  if (process.platform !== "win32" || pid === undefined)
    return Effect.sync(kill);
  return Effect.callback<undefined>((resume) => {
    const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    taskkill.once("error", () => {
      kill();
      resume(Effect.undefined);
    });
    taskkill.once("close", () => {
      resume(Effect.undefined);
    });
  });
}

/** Kill and reap an interrupted compiler before its temporary files are removed. */
export const runChild = Effect.fn("Docs.runChild")(function* (
  command: string,
  args: string[],
  cwd: string,
) {
  return yield* Effect.acquireUseRelease(
    toolTry("start compiler", () => {
      const child = spawn(command, args, { cwd, stdio: "inherit" });
      // Listen before an early spawn error can be emitted.
      const exit = Deferred.makeUnsafe<number, Error>();
      child.once("error", (cause) => {
        Deferred.doneUnsafe(exit, Effect.fail(cause));
      });
      child.once("close", (code) => {
        Deferred.doneUnsafe(exit, Effect.succeed(code ?? 1));
      });
      return { child, exit };
    }),
    ({ exit }) =>
      exit.pipe(
        Deferred.await,
        Effect.mapError((cause) =>
          ToolError.make({ operation: "run compiler", cause }),
        ),
      ),
    ({ child, exit }) =>
      Effect.gen(function* () {
        if (child.exitCode === null && child.signalCode === null)
          yield* killTree(child.pid, () => {
            child.kill("SIGKILL");
          });
        yield* exit.pipe(Deferred.await, Effect.ignore);
      }),
  );
});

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
const runToolMain = Runtime.makeRunMain(({ fiber }) => {
  let received: InterruptSignal | undefined;
  const handlers = interruptSignals.map((signal) => {
    const handler = () => {
      if (received) {
        process.exit(signalExitCodes[signal]);
      }
      received = signal;
      fiber.interruptUnsafe();
    };
    process.on(signal, handler);
    return () => {
      process.off(signal, handler);
    };
  });
  fiber.addObserver((exit) => {
    for (const remove of handlers) remove();
    if (Exit.isSuccess(exit)) return;
    process.exitCode =
      received && Cause.hasInterruptsOnly(exit.cause)
        ? signalExitCodes[received]
        : 1;
  });
});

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
    ToolFiles | HttpClient.HttpClient | Digest.Digest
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
    { disableErrorReporting: true },
  );
}
