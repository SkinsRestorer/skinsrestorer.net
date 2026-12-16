import assert from "node:assert/strict";
import { test } from "node:test";
import { Config, Effect } from "effect";
import { effectTest } from "@/tests/effect-test";
import {
  forwardCspReport,
  handleCspReport,
  isCspReportContentType,
  readBoundedText,
  sanitizeCspReport,
} from "./csp-report";
import { fakeFetchLayer, withFetch } from "@/test/fakes";
import { fromJson, toJson } from "@/test/json";

const hash = "a3f6c2b1d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d";

test("report-uri reports lose queries, fragments, and script samples", () => {
  const body = toJson({
    "csp-report": {
      "document-uri": `https://skinsrestorer.net/studio?texture=${hash}#top`,
      referrer: "https://skinsrestorer.net/upload?skin=red-hat",
      "blocked-uri": "https://evil.example/x.js?id=1",
      "violated-directive": "script-src-elem",
      "source-file": "https://skinsrestorer.net/_build/a.js?v=2",
      "script-sample": `load("${hash}")`,
      "line-number": 4,
      "blocked-uri-keyword": "inline",
    },
  });
  assert.deepEqual(fromJson(sanitizeCspReport(body) ?? ""), {
    "csp-report": {
      "document-uri": "https://skinsrestorer.net/studio",
      referrer: "https://skinsrestorer.net/upload",
      "blocked-uri": "https://evil.example/x.js",
      "violated-directive": "script-src-elem",
      "source-file": "https://skinsrestorer.net/_build/a.js",
      "line-number": 4,
      "blocked-uri-keyword": "inline",
    },
  });
});

test("Reporting API batches are sanitized per report", () => {
  const body = toJson([
    {
      type: "csp-violation",
      url: `https://skinsrestorer.net/generator?texture=${hash}`,
      user_agent: "Mozilla/5.0",
      body: {
        documentURL: `https://skinsrestorer.net/generator?texture=${hash}`,
        blockedURL: "inline",
        sample: "alert(1)",
      },
    },
  ]);
  assert.deepEqual(fromJson(sanitizeCspReport(body) ?? ""), [
    {
      type: "csp-violation",
      url: "https://skinsrestorer.net/generator",
      user_agent: "Mozilla/5.0",
      body: {
        documentURL: "https://skinsrestorer.net/generator",
        blockedURL: "inline",
      },
    },
  ]);
});

test("bodies that are not JSON reports are rejected", () => {
  assert.equal(sanitizeCspReport("not json"), undefined);
  assert.equal(sanitizeCspReport('"text"'), undefined);
  assert.equal(sanitizeCspReport("null"), undefined);
});

test("only the two CSP report content types are accepted", () => {
  assert.ok(isCspReportContentType("application/csp-report"));
  assert.ok(isCspReportContentType("application/reports+json; charset=utf-8"));
  assert.ok(!isCspReportContentType("application/json"));
  assert.ok(!isCspReportContentType(null));
});

test("JSON that is not a CSP violation report is not forwarded", () => {
  assert.equal(sanitizeCspReport('{"event":"$pageview"}'), undefined);
  assert.equal(sanitizeCspReport('{"csp-report":"text"}'), undefined);
  assert.equal(sanitizeCspReport("[]"), undefined);
  assert.equal(
    sanitizeCspReport('[{"type":"deprecation","body":{"id":"x"}}]'),
    undefined,
  );
  // Other top-level fields and other report types are dropped.
  assert.deepEqual(
    fromJson(
      sanitizeCspReport(
        toJson({ "csp-report": { "line-number": 1 }, extra: "x" }),
      ) ?? "",
    ),
    { "csp-report": { "line-number": 1 } },
  );
  assert.deepEqual(
    fromJson(
      sanitizeCspReport(
        toJson([
          { type: "csp-violation", body: { blockedURL: "eval" } },
          { type: "intervention", body: {} },
        ]),
      ) ?? "",
    ),
    [{ type: "csp-violation", body: { blockedURL: "eval" } }],
  );
});

function chunks(...parts: string[]) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts.shift();
      if (part === undefined) controller.close();
      else controller.enqueue(encoder.encode(part));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

const read = (body: ReadableStream<Uint8Array> | null) =>
  readBoundedText(body, 5);

effectTest("bodies are read up to the byte limit", () =>
  Effect.gen(function* () {
    // "é" takes two bytes, so this body is exactly 5 bytes long.
    const small = chunks("ab", "c\u00E9");
    const smallText = yield* read(small.stream);
    assert.equal(smallText, "abc\u00E9");
    // A chunked body without Content-Length stops at the limit.
    const large = chunks("abc", "def", "never read");
    const largeText = yield* read(large.stream);
    assert.equal(largeText, undefined);
    assert.ok(large.cancelled());
    const emptyText = yield* read(null);
    assert.equal(emptyText, "");
  }),
);

effectTest(
  "reports go to PostHog with the project token from the environment",
  () =>
    Effect.gen(function* () {
      const requests: { url: string; init: RequestInit | undefined }[] = [];
      yield* forwardCspReport("{}", "application/csp-report").pipe(
        withFetch({
          fetch: (input, init) => {
            requests.push({
              url: input instanceof Request ? input.url : input.toString(),
              init,
            });
            return Promise.resolve(new Response(null, { status: 200 }));
          },
        }),
      );
      // Bun loads the project token from .env before the tests run.
      const token = yield* Config.String("VITE_POSTHOG_KEY");
      assert.ok(token);
      assert.equal(requests.length, 1);
      assert.equal(
        requests[0]?.url,
        `https://t.skinsrestorer.net/report/?token=${token}`,
      );
      const body = requests[0].init?.body;
      assert.ok(body instanceof Uint8Array);
      assert.equal(new TextDecoder().decode(body), "{}");
      assert.equal(
        new Headers(requests[0].init?.headers).get("content-type"),
        "application/csp-report",
      );
    }),
  { layer: fakeFetchLayer },
);

const status = (body: string, contentType = "application/csp-report") =>
  handleCspReport(
    new Request("https://skinsrestorer.net/api/csp-report", {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    }),
  ).pipe(
    Effect.map((response) => response.status),
    withFetch({
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    }),
  );

effectTest(
  "the handler rejects other content types, large bodies, and other JSON",
  () =>
    Effect.gen(function* () {
      const jsonStatus = yield* status("{}", "application/json");
      assert.equal(jsonStatus, 415);
      const largeStatus = yield* status("x".repeat(64 * 1024 + 1));
      assert.equal(largeStatus, 413);
      const otherStatus = yield* status('{"type":"other"}');
      assert.equal(otherStatus, 400);
      const reportStatus = yield* status('{"csp-report":{}}');
      assert.equal(reportStatus, 204);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "local and preview reports never reach production analytics",
  () =>
    Effect.gen(function* () {
      for (const origin of [
        "http://localhost:3000",
        "https://preview.skinsrestorer.net",
        "https://skinsrestorer.net.example.org",
        "https://skinsrestorer.net",
      ]) {
        let count = 0;
        const response = yield* handleCspReport(
          new Request(`${origin}/api/csp-report`, {
            method: "POST",
            headers: { "Content-Type": "application/csp-report" },
            body: '{"csp-report":{"document-uri":"https://skinsrestorer.net/studio"}}',
          }),
        ).pipe(
          withFetch({
            fetch: () => {
              count++;
              return Promise.resolve(new Response(null, { status: 200 }));
            },
          }),
        );
        assert.equal(response.status, 204);
        assert.equal(count, origin === "https://skinsrestorer.net" ? 1 : 0);
      }
    }),
  { layer: fakeFetchLayer },
);

test("deep untrusted reports are bounded before serialization", () => {
  const body = `{"csp-report":{"extra":${"[".repeat(
    10_000,
  )}"private"${"]".repeat(10_000)}}}`;
  const report = sanitizeCspReport(body);
  assert.ok(report && !report.includes("private"));
});
