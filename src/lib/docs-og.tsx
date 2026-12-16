import { Effect, Schema } from "effect";
import { ImageResponse } from "takumi-js/response";
import { jsonKey } from "./utils";
import { workerCache } from "./worker-cache";
import cyrillicFont from "@fontsource-variable/geist/files/geist-cyrillic-wght-normal.woff2?inline";

// The inline import is a data URL, so the font bytes follow the comma.
const [, cyrillicBase64 = ""] = cyrillicFont.split(",");
const cyrillic = Uint8Array.from(
  atob(cyrillicBase64),
  (char) => char.codePointAt(0) ?? 0,
);

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class DocsImageError extends Schema.TaggedError<
  DocsImageError,
  { readonly brand: unique symbol }
>()("DocsImageError", {
  operation: Schema.Literals(["hash", "body"]),
  cause: Schema.Unknown,
}) {}

interface DocsImageText {
  title: string;
  description?: string | undefined;
}

const BROWSER_CACHE_CONTROL = "public, max-age=3600";
// Keys include a hash of the text, so an edited page gets a new entry. The TTL
// bounds how long a layout change takes to reach cached images.
const SHARED_CACHE_CONTROL = "public, max-age=86400";

function renderDocsImage({ title, description }: DocsImageText) {
  return new ImageResponse(
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        fontFamily: "Geist Cyrillic",
        width: "100%",
        height: "100%",
        padding: 64,
        backgroundColor: "#10151e",
        color: "white",
        borderBottom: "18px solid #ffce46",
      }}
    >
      {/* Long front matter ends with an ellipsis instead of overflowing. */}
      <p style={{ fontSize: 72, fontWeight: 800, margin: 0, lineClamp: 2 }}>
        {title}
      </p>
      <p
        style={{ fontSize: 40, color: "#adbbce", marginTop: 24, lineClamp: 3 }}
      >
        {description}
      </p>
      <p style={{ fontSize: 48, color: "#ffce46", marginTop: "auto" }}>
        SkinsRestorer
      </p>
    </div>,
    {
      width: 1200,
      fonts: [{ name: "Geist Cyrillic", data: cyrillic }],
      height: 630,
      format: "png",
    },
  );
}

const textVersion = Effect.fn("DocsImage.textVersion")(function* ({
  title,
  description,
}: DocsImageText) {
  const digest = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(jsonKey([title, description ?? ""])),
      ),
    catch: (cause) => DocsImageError.make({ operation: "hash", cause }),
  });
  return Array.from(new Uint8Array(digest).subarray(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
});

/**
 * Render a page image once per data center. Workers responses skip the edge
 * cache, so the shared Cache API holds the PNG under its canonical URL. A
 * cache failure renders the image instead.
 */
export const generateDocsImage = Effect.fn("DocsImage.generate")(function* (
  canonicalUrl: string,
  text: DocsImageText,
) {
  const cache = workerCache();
  const key = `${canonicalUrl}?v=${yield* textVersion(text)}`;
  const cached = cache
    ? yield* Effect.tryPromise({
        try: () => cache.match(key),
        catch: String,
      }).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  const body = yield* Effect.tryPromise({
    try: () => (cached ?? renderDocsImage(text)).arrayBuffer(),
    catch: (cause) => DocsImageError.make({ operation: "body", cause }),
  });
  if (cache && !cached)
    yield* Effect.tryPromise({
      try: () =>
        cache.put(
          key,
          new Response(body, {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": SHARED_CACHE_CONTROL,
            },
          }),
        ),
      catch: String,
    }).pipe(Effect.catch(() => Effect.logDebug("Docs og failed")));
  return new Response(body, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": BROWSER_CACHE_CONTROL,
    },
  });
});
