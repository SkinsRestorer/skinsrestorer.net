import {
  Deferred,
  type Duration,
  Effect,
  Fiber,
  FiberSet,
  Schema,
} from "effect";

/** The browser refused a clipboard write. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class ClipboardError extends Schema.TaggedError<
  ClipboardError,
  { readonly brand: unique symbol }
>()("ClipboardError", { cause: Schema.Unknown }) {}

/**
 * Write `text` to the clipboard. The write starts when the effect starts, so
 * run it inside the click that asked for it.
 */
export const writeClipboardText = (text: string) =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: (cause) => ClipboardError.make({ cause }),
  });

// Start the write inside the click so Safari keeps the user activation.
// Chrome requires a Blob with the same type as its ClipboardItem entry.
const writeBlob = (blob: Promise<Blob>) =>
  navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);

/** Download once, even if the browser only accepts a plain text write. */
export const writePendingText = Effect.fn("Clipboard.writePendingText")(
  function* <E, R>(
    load: Effect.Effect<string, E, R>,
    write = writeBlob,
    fallback = writeClipboardText,
  ) {
    const contents = yield* Deferred.make<Blob, E>();
    const forBrowser = yield* FiberSet.makeRuntimePromise();
    const blob = contents.pipe(Deferred.await, forBrowser);

    // Observe both outcomes immediately, even when write throws synchronously.
    const writing = yield* Effect.forkChild(
      Effect.forEach(
        [() => blob, () => write(blob)],
        (start: () => Promise<unknown>) =>
          Effect.tryPromise({
            try: start,
            catch: (cause) => ClipboardError.make({ cause }),
          }),
        { concurrency: "unbounded", discard: true },
      ),
      { startImmediately: true },
    );
    const text = yield* load.pipe(
      Effect.onError((cause) => Deferred.failCause(contents, cause)),
    );
    yield* Deferred.succeed(contents, new Blob([text], { type: "text/plain" }));
    return yield* Fiber.join(writing).pipe(Effect.catch(() => fallback(text)));
  },
  Effect.scoped,
);

/** Show a confirmation, then hide it after `duration`. */
export const flash = (
  show: (visible: boolean) => void,
  duration: Duration.Input,
) =>
  Effect.sync(() => {
    show(true);
  }).pipe(
    Effect.andThen(Effect.sleep(duration)),
    Effect.andThen(
      Effect.sync(() => {
        show(false);
      }),
    ),
  );
