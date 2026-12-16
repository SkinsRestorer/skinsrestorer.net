import { Cause, type Duration, Effect, Fiber, Result, Schema } from "effect";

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

const observeWrite = (pending: Promise<unknown>) =>
  Effect.tryPromise({
    try: () => pending,
    catch: (cause) => ClipboardError.make({ cause }),
  });

/** Download once, even if the browser only accepts a plain text write. */
export const writePendingText = Effect.fn("Clipboard.writePendingText")(
  function* <E, R>(
    load: Effect.Effect<string, E, R>,
    write = writeBlob,
    fallback = writeClipboardText,
  ) {
    const blob = Promise.withResolvers<Blob>();
    const pending = Result.try(() => write(blob.promise));
    if (Result.isFailure(pending))
      return yield* load.pipe(Effect.flatMap(fallback));

    // Observe both outcomes immediately. The browser may reject the write
    // before it reads the Blob, even if the download also fails.
    const writing = yield* Effect.forkChild(
      Effect.all([observeWrite(blob.promise), observeWrite(pending.success)], {
        concurrency: "unbounded",
        discard: true,
      }),
      { startImmediately: true },
    );
    const text = yield* load.pipe(
      Effect.onError((cause) =>
        Effect.sync(() => {
          blob.reject(Cause.squash(cause));
        }),
      ),
    );
    blob.resolve(new Blob([text], { type: "text/plain" }));
    return yield* Fiber.join(writing).pipe(Effect.catch(() => fallback(text)));
  },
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
