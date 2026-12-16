import { Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { runHttpEffect } from "../../src/lib/effect-http";

/**
 * One request to the site under test, read in full within 15 seconds. The
 * result is a Web `Response`, so tests check it like a browser would.
 */
export function requestSite(
  url: URL,
  options: { method?: "GET" | "HEAD"; redirect?: RequestRedirect } = {},
) {
  return runHttpEffect(
    HttpClient.execute(
      HttpClientRequest.make(options.method ?? "GET")(url),
    ).pipe(
      Effect.flatMap((response) =>
        response.arrayBuffer.pipe(
          Effect.map(
            (body) =>
              new Response(body.byteLength === 0 ? null : body, {
                status: response.status,
                headers: response.headers,
              }),
          ),
        ),
      ),
      Effect.provideService(
        FetchHttpClient.RequestInit,
        options.redirect ? { redirect: options.redirect } : {},
      ),
    ),
    AbortSignal.timeout(15_000),
  );
}
