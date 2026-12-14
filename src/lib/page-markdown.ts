import { Effect, Schema } from "effect";
import { readHttpText, runHttpEffect } from "@/lib/effect-http";

const cache = new Map<string, string>();

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class MarkdownLoadError extends Schema.TaggedError<
  MarkdownLoadError,
  { readonly brand: unique symbol }
>()("MarkdownLoadError", {
  url: Schema.String,
  cause: Schema.Unknown,
}) {}

const loadMarkdownEffect = Effect.fn("Docs.loadMarkdown")(function* (
  url: string,
) {
  const cached = cache.get(url);
  if (cached !== undefined) return cached;
  const content = yield* readHttpText(url).pipe(
    Effect.flatMap((response) =>
      response.ok
        ? Effect.succeed(response.text)
        : Effect.fail(MarkdownLoadError.make({ url, cause: response.status })),
    ),
    Effect.mapError((cause) =>
      Schema.is(MarkdownLoadError)(cause)
        ? cause
        : MarkdownLoadError.make({ url, cause }),
    ),
  );
  cache.set(url, content);
  return content;
});

/** The read has a deadline, so the copy button cannot stay busy. */
export const loadMarkdown = (url: string) =>
  runHttpEffect(loadMarkdownEffect(url));
