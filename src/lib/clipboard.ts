import { type Duration, Effect, Schema } from "effect";

/** The browser refused a clipboard write. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class ClipboardError extends Schema.TaggedError<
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
