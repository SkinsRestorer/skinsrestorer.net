import { Effect, Schedule, Schema } from "effect";
import { HttpError, readHttpJson } from "./effect-http";
import { docsMetadataUrl, type Locale, locales } from "./i18n";
import { messageFields } from "./messages";

const language = Schema.Literals(locales);
const footerLink = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

export const docsMetadata = Schema.Struct({
  path: Schema.String,
  url: Schema.String,
  locale: language,
  contentLocale: language,
  alternatives: Schema.Array(language),
  title: Schema.String,
  description: Schema.String,
  full: Schema.optionalKey(Schema.Boolean),
  version: Schema.String,
  appliesTo: Schema.String,
  reviewed: Schema.String,
  image: Schema.String,
  breadcrumbs: Schema.Array(
    Schema.Struct({ name: Schema.String, url: Schema.String }),
  ),
  links: Schema.Record(
    Schema.String,
    Schema.Struct({
      title: Schema.String,
      url: Schema.String,
      description: Schema.optionalKey(Schema.String),
    }),
  ),
  neighbours: Schema.Struct({
    previous: Schema.optionalKey(footerLink),
    next: Schema.optionalKey(footerLink),
  }),
});
export type DocsMetadata = typeof docsMetadata.Type;

/** Retry a dropped GET once. Only a missing file should show the 404 page. */
export function readDocsMetadata(locale: Locale, slugs: readonly string[]) {
  return readHttpJson(docsMetadataUrl(locale, slugs), docsMetadata).pipe(
    Effect.flatMap((response) =>
      response.ok
        ? Effect.succeed(response.data)
        : Effect.fail(
            HttpError.make({
              reason: "response",
              status: response.status,
              ...messageFields("errors.serviceStatus", {
                status: response.status,
              }),
              ...(response.retryAfterSeconds && {
                retryAfterSeconds: response.retryAfterSeconds,
              }),
            }),
          ),
    ),
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.undefined,
    ),
    Effect.retry({
      times: 1,
      schedule: Schedule.spaced("250 millis"),
      while: (error) =>
        !error.retryAfterSeconds &&
        (error.reason === "transport" ||
          error.reason === "timeout" ||
          error.status === 502 ||
          error.status === 503 ||
          error.status === 504),
    }),
  );
}
