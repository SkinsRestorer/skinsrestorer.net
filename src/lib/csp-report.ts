import { Effect, Option, Record as Rec, Schema } from "effect";
import { HttpBody, HttpClientRequest } from "effect/http";
import { readHttpBytes } from "./effect-http";
import { isProductionOrigin, POSTHOG_HOST } from "./posthog-hosts";

// The public project token that the browser bundle also sends events with.
// Vite inlines it at build time, in the worker as in the browser.
const posthogToken: string | undefined = import.meta.env["VITE_POSTHOG_KEY"];

/** Browsers send a few kilobytes per report; anything larger is not a report. */
const MAX_CSP_REPORT_BYTES = 64 * 1024;

const reportContentTypes = new Set([
  "application/csp-report",
  "application/reports+json",
]);

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class CspReportReadError extends Schema.TaggedError<
  CspReportReadError,
  { readonly brand: unique symbol }
>()("CspReportReadError", { cause: Schema.Unknown }) {}

const json = Schema.fromJsonString(Schema.Unknown);

// Script samples copy page content into the report.
const droppedFields = new Set(["script-sample", "sample"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const parseUrl = Option.liftThrowable((value: string) => new URL(value));

/** Keep the origin and path of a URL; drop its query, fragment, and user info. */
function stripUrl(value: string): string {
  if (!/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) return value;
  return parseUrl(value).pipe(
    Option.map((url) => `${url.origin}${url.pathname}`),
    Option.getOrElse(() => value),
  );
}

function sanitize(value: unknown, depth = 0): unknown {
  // CSP reports are shallow. Bound untrusted JSON before walking or re-encoding it.
  if (depth > 16) return null;
  if (typeof value === "string") return stripUrl(value);
  if (Array.isArray(value))
    return value.map((item) => sanitize(item, depth + 1));
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Rec.toEntries(value)) {
    if (!droppedFields.has(key)) result[key] = sanitize(field, depth + 1);
  }
  return result;
}

/**
 * Keep only CSP violation reports, so the endpoint cannot relay other JSON
 * to PostHog under the site's token.
 */
function cspReports(report: unknown): unknown {
  if (Array.isArray(report)) {
    const violations = report.filter(
      (item: unknown) =>
        isRecord(item) &&
        item["type"] === "csp-violation" &&
        isRecord(item["body"]),
    );
    return violations.length > 0 ? violations : undefined;
  }
  if (isRecord(report) && isRecord(report["csp-report"]))
    return { "csp-report": report["csp-report"] };
  return undefined;
}

/**
 * Remove query strings and fragments from every URL in a CSP report, in both
 * the `report-uri` and the Reporting API format, and drop script samples.
 * Page addresses can carry texture hashes.
 * Returns undefined when the body is not a JSON CSP report.
 */
export function sanitizeCspReport(body: string): string | undefined {
  return Schema.decodeOption(json)(body).pipe(
    Option.flatMap((value) => Option.fromUndefinedOr(cspReports(value))),
    Option.flatMap((report) => Schema.encodeOption(json)(sanitize(report))),
    Option.getOrUndefined,
  );
}

/**
 * Read a request body as text, up to `maxBytes`. Returns undefined when the
 * body is longer, without reading the rest. A chunked request has no
 * Content-Length, so the length header alone cannot limit it.
 */
export const readBoundedText = Effect.fn("CspReport.readBoundedText")(
  function* (body: ReadableStream<Uint8Array> | null, maxBytes: number) {
    if (!body) return "";
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: (cause) => CspReportReadError.make({ cause }),
      });
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        yield* Effect.tryPromise({
          try: () => reader.cancel(),
          catch: (cause) => CspReportReadError.make({ cause }),
        }).pipe(Effect.catch(() => Effect.logDebug("Csp report failed")));
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  },
);

export function isCspReportContentType(contentType: string | null) {
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return reportContentTypes.has(type);
}

/**
 * Forward a sanitized report to PostHog. Failures are dropped, not retried.
 * Without a project token, the report is dropped.
 */
export function forwardCspReport(body: string, contentType: string) {
  if (!posthogToken) return Effect.void;
  return readHttpBytes(
    HttpClientRequest.post(
      `${POSTHOG_HOST}/report/?token=${encodeURIComponent(posthogToken)}`,
      { body: HttpBody.text(body, contentType) },
    ),
    { timeoutMs: 5000, maxBytes: 16 * 1024 },
  ).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logDebug("Csp report failed")),
  );
}

/**
 * Check, sanitize, and forward one report. The visitor's request headers,
 * such as the IP address, stay here.
 */
export const handleCspReport = Effect.fn("CspReport.handle")(function* (
  request: Request,
) {
  const contentType = request.headers.get("Content-Type");
  if (!contentType || !isCspReportContentType(contentType))
    return new Response(null, { status: 415 });
  const body = yield* readBoundedText(request.body, MAX_CSP_REPORT_BYTES);
  if (body === undefined) return new Response(null, { status: 413 });
  const report = sanitizeCspReport(body);
  if (!report) return new Response(null, { status: 400 });
  if (isProductionOrigin(new URL(request.url).origin))
    yield* forwardCspReport(report, contentType);
  return new Response(null, { status: 204 });
});
