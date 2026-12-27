import assert from "node:assert/strict";
import { afterEach } from "bun:test";
import { Effect, Fiber, Result } from "effect";
import { assertPending, readTestBody, effectTest } from "@/tests/effect-test";
import { TestClock } from "effect/testing";
import { runHttpEffect } from "./effect-http";
import {
  checkMineSkinJobEffect,
  fetchCapeSupportEffect,
  fetchMineSkinSupportedCapesEffect,
  type MineSkinUploadOptions,
  uploadMineSkinFileEffect,
} from "./mineskin";
import {
  failedRequest,
  fakeFetchLayer,
  mockFetch,
  never,
  withFetch,
} from "@/test/fakes";

const uploadMineSkinFile = (options: MineSkinUploadOptions) =>
  runHttpEffect(uploadMineSkinFileEffect(options));

const skin = {
  uuid: "skin-id",
  texture: { data: { value: "", signature: "" } },
};
const file = new File([new Uint8Array([1, 2, 3])], "skin.png", {
  type: "image/png",
});

let network: ReturnType<typeof mockFetch> | undefined;

/** Answer each request with `respond`, replacing any earlier fake. */
function serve(respond: Parameters<typeof mockFetch>[0]) {
  network?.restore();
  network = mockFetch(respond);
  return network.calls;
}

afterEach(() => {
  network?.restore();
  network = undefined;
});

/**
 * Upload with virtual time, so queue polls run without real delays. Each step
 * lets pending responses settle before the clock moves on.
 */
function uploadInVirtualTime(
  options: MineSkinUploadOptions,
  respond: () => Response,
) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const upload = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(uploadMineSkinFileEffect(options));
    const driveClock = yield* Effect.gen(function* () {
      // Let the pending response arrive on the next real timer turn.
      yield* TestClock.withLive(Effect.sleep(1));
      yield* TestClock.adjust(1000);
    }).pipe(Effect.forever, Effect.forkChild);
    return yield* Fiber.join(fiber).pipe(
      Effect.ensuring(Fiber.interrupt(driveClock)),
    );
  }).pipe(
    withFetch({
      fetch: (input, init) => {
        calls.push({
          url: input instanceof Request ? input.url : input.toString(),
          init,
        });
        return Promise.resolve(respond());
      },
    }),
  );
  return { calls, result: upload };
}

effectTest(
  "polls queued uploads and preserves credentials and cape fields",
  () =>
    Effect.gen(function* () {
      const responses = [
        { success: true, job: { id: "job-id", status: "waiting" } },
        { success: true, job: { id: "job-id", status: "active" } },
        { success: true, job: { id: "job-id", status: "completed" }, skin },
      ];
      const { calls: fetchMock, result } = uploadInVirtualTime(
        {
          file,
          variant: "slim",
          capeUuid: "cape-id",
          apiKey: "  Bearer test-key  ",
        },
        () => Response.json(responses.shift()),
      );

      const upload = yield* result;
      assert.deepEqual(upload.skin, skin);
      assert.equal(fetchMock.length, 3);
      const [enqueue, ...polls] = fetchMock;
      const form = enqueue?.init?.body;
      assert.ok(form instanceof FormData);
      assert.equal(form.get("cape"), "cape-id");
      assert.equal(form.get("variant"), "slim");
      const uploaded = form.get("file");
      assert.ok(uploaded instanceof File);
      const uploadedText = yield* readTestBody(() => uploaded.text());
      const fileText = yield* readTestBody(() => file.text());
      assert.equal(uploadedText, fileText);
      for (const call of polls) {
        assert.equal(call.url, "https://api.mineskin.org/v2/queue/job-id");
        assert.equal(
          new Headers(call.init?.headers).get("Authorization"),
          "Bearer test-key",
        );
      }
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "loads completed job results when the skin is not included",
  () =>
    Effect.gen(function* () {
      for (const queued of [false, true]) {
        const job = { id: "job-id", status: "completed", result: skin.uuid };
        const responses = [
          ...(queued
            ? [{ success: true, job: { id: job.id, status: "waiting" } }]
            : []),
          { success: true, job, skin: queued ? false : null },
          { success: true, skin },
        ];
        const { calls: fetchMock, result: upload } = uploadInVirtualTime(
          { file, variant: "classic", apiKey: "test-key" },
          () => Response.json(responses.shift()),
        );
        const result = yield* upload;

        assert.deepEqual(result.skin, skin);
        assert.deepEqual("job" in result && result.job, job);
        assert.equal(fetchMock.length, queued ? 3 : 2);
        const request = yield* Effect.fromNullishOr(fetchMock.at(-1));
        assert.equal(
          request.url,
          `https://api.mineskin.org/v2/skins/${skin.uuid}`,
        );
        assert.equal(
          new Headers(request.init?.headers).get("Authorization"),
          "Bearer test-key",
        );
      }
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "accepts null names in cached, queued, and fetched MineSkin results",
  () =>
    Effect.gen(function* () {
      // Public MineSkin skin responses include name: null for unnamed skins.
      const unnamedSkin = { ...skin, name: null };
      const completed = {
        success: true,
        job: { id: "job-id", status: "completed", result: skin.uuid },
        skin: unnamedSkin,
      };
      for (const responses of [
        [completed],
        [
          { success: true, job: { id: "job-id", status: "waiting" } },
          completed,
        ],
        [
          { ...completed, skin: false },
          { success: true, skin: unnamedSkin },
        ],
      ]) {
        const expectedRequests = responses.length;
        const { calls, result } = uploadInVirtualTime(
          { file, variant: "slim" },
          () => Response.json(responses.shift()),
        );
        const upload = yield* result;
        assert.deepEqual(upload.skin, unnamedSkin);
        assert.equal(calls.length, expectedRequests);
        assert.equal(
          calls.filter(({ init }) => init?.method === "POST").length,
          1,
        );
      }
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "rejects missing or failed skin lookups without resubmitting the upload",
  () =>
    Effect.gen(function* () {
      for (const response of [
        Response.json({ success: true, skin: false }),
        Response.json({ success: false }, { status: 404 }),
      ]) {
        const responses = [
          Response.json({
            success: true,
            job: { id: "job-id", status: "completed", result: skin.uuid },
          }),
          response,
        ];
        const fetchMock = serve(() => {
          const next = responses.shift();
          assert.ok(next, "Missing response");
          return Promise.resolve(next);
        });

        yield* Effect.promise(() =>
          assert.rejects(uploadMineSkinFile({ file, variant: "classic" })),
        );
        assert.equal(fetchMock.length, 2);
      }
    }),
);

effectTest(
  "accepts immediate proxy results without forwarding the API key",
  () =>
    Effect.gen(function* () {
      const proxySkin = { url: "skinsrestorer-axolotl://v2.test-payload" };
      const fetchMock = serve(() =>
        Promise.resolve(
          Response.json({
            success: true,
            skin: proxySkin,
            warnings: [],
            messages: [],
          }),
        ),
      );
      const result = yield* Effect.promise(() =>
        uploadMineSkinFile({
          file,
          variant: "classic",
          capeUuid: "cape-id",
          apiKey: "private-key",
          useCapeProxy: true,
        }),
      );
      assert.deepEqual(result.skin, proxySkin);
      assert.equal(fetchMock.length, 1);
      const { url, init: options } = yield* Effect.fromNullishOr(fetchMock[0]);
      assert.equal(url, "https://axolotl.skinsrestorer.net/mineskin/skins");
      assert.equal(new Headers(options?.headers).has("Authorization"), false);
      assert.ok(options?.body instanceof FormData);
      assert.equal(options.body.get("capeUuid"), "cape-id");
      assert.equal(options.body.has("cape"), false);
    }),
);

effectTest(
  "rejects missing proxy results and errors without retrying the upload",
  () =>
    Effect.gen(function* () {
      for (const body of [
        { success: true, skin: null, warnings: [], messages: [] },
        { success: true },
        { success: true, skin: {} },
        { success: true, skin: { url: "" } },
        { success: false, errors: [{ message: "Rejected" }] },
        { error: "Proxy unavailable" },
      ]) {
        const calls = serve(() => Promise.resolve(Response.json(body)));
        yield* Effect.promise(() =>
          assert.rejects(
            uploadMineSkinFile({
              file,
              variant: "classic",
              capeUuid: "cape-id",
              useCapeProxy: true,
            }),
          ),
        );
        assert.equal(calls.length, 1);
      }
    }),
);

effectTest(
  "the official MineSkin route still requires full skin metadata",
  () =>
    Effect.gen(function* () {
      const calls = serve(() =>
        Promise.resolve(
          Response.json({
            success: true,
            skin: { url: "https://minesk.in/skin-id" },
          }),
        ),
      );
      yield* Effect.promise(() =>
        assert.rejects(
          uploadMineSkinFile({ file, variant: "classic" }),
          /invalid response/u,
        ),
      );
      assert.equal(calls.length, 1);
    }),
);

effectTest(
  "rejects failed or incomplete results instead of polling forever",
  () =>
    Effect.gen(function* () {
      const cases = [
        Response.json({ error: "Proxy unavailable" }, { status: 503 }),
        Response.json({ success: false, errors: [{ message: "Rejected" }] }),
        Response.json({ success: true, skin }, { status: 500 }),
        Response.json({
          success: true,
          job: { id: "job-id", status: "failed" },
        }),
        Response.json({
          success: true,
          job: { id: "job-id", status: "completed" },
        }),
        Response.json({ success: true }),
      ];
      for (const response of cases) {
        const fetchMock = serve(() => Promise.resolve(response));
        yield* Effect.promise(() =>
          assert.rejects(uploadMineSkinFile({ file, variant: "classic" })),
        );
        assert.equal(fetchMock.length, 1);
      }
    }),
);

effectTest("does not fetch capes when the API key lacks access", () =>
  Effect.gen(function* () {
    const fetchMock = serve(() =>
      Promise.resolve(Response.json({ success: true, grants: {} })),
    );
    const support = yield* Effect.promise(() =>
      runHttpEffect(fetchCapeSupportEffect("test-key")),
    );
    assert.deepEqual(support, {
      hasCapeGrant: false,
      capes: [],
    });
    assert.equal(fetchMock.length, 1);
  }),
);

effectTest(
  "Effect polling uses virtual time and interruption never resubmits an upload",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      yield* Effect.gen(function* () {
        const upload = yield* Effect.forkChild(
          uploadMineSkinFileEffect({ file, variant: "classic" }),
        );
        yield* TestClock.adjust(999);
        assert.equal(calls, 1);
        yield* TestClock.adjust(1);
        assert.equal(calls, 2);
        yield* Fiber.interrupt(upload);
        yield* TestClock.adjust(10_000);
        assert.equal(calls, 2);
      }).pipe(
        withFetch({
          fetch: () => {
            calls++;
            return Promise.resolve(
              Response.json({ job: { id: "job", status: "waiting" } }),
            );
          },
        }),
      );
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "supported capes are normalized and private fields are validated at the boundary",
  () =>
    Effect.gen(function* () {
      serve(() =>
        Promise.resolve(
          Response.json({
            capes: [
              {
                uuid: "yes",
                alias: "Cape",
                url: "http://textures.example/cape",
                supported: true,
              },
              {
                uuid: "no",
                alias: "No",
                url: "http://textures.example/no",
                supported: false,
              },
            ],
          }),
        ),
      );
      const capes = yield* Effect.promise(() =>
        runHttpEffect(fetchMineSkinSupportedCapesEffect()),
      );
      assert.deepEqual(capes, [
        {
          uuid: "yes",
          alias: "Cape",
          url: "https://textures.example/cape",
          supported: true,
        },
      ]);
    }),
);

effectTest(
  "Axolotl uploads wait for generation and time out without resubmitting",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const outcome = yield* Effect.gen(function* () {
        const upload = yield* uploadMineSkinFileEffect({
          file,
          variant: "classic",
          capeUuid: "cape-id",
          useCapeProxy: true,
        }).pipe(Effect.result, Effect.forkChild);
        // Small reads time out after 10 seconds. A generating upload does not.
        yield* TestClock.adjust(60_000);
        assertPending(upload);
        yield* TestClock.adjust(30_000);
        return yield* Fiber.join(upload);
      }).pipe(
        withFetch({
          fetch: () => {
            calls++;
            return never();
          },
        }),
      );
      assert.ok(Result.isFailure(outcome));
      assert.equal(outcome.failure.messageKey, "errors.uploadTimedOut");
      assert.match(outcome.failure.message, /may still create the skin/u);
      assert.equal(calls, 1);
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "queue polling stops after its deadline without resubmitting",
  () =>
    Effect.gen(function* () {
      const methods: (string | undefined)[] = [];
      const outcome = yield* Effect.gen(function* () {
        const upload = yield* uploadMineSkinFileEffect({
          file,
          variant: "classic",
        }).pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust(119_999);
        assertPending(upload);
        yield* TestClock.adjust(1);
        return yield* Fiber.join(upload);
      }).pipe(
        withFetch({
          fetch: (_url, init) => {
            methods.push(init?.method);
            return Promise.resolve(
              Response.json({ job: { id: "job", status: "waiting" } }),
            );
          },
        }),
      );
      assert.ok(Result.isFailure(outcome));
      assert.equal(outcome.failure.messageKey, "errors.jobTimedOut");
      assert.equal(outcome.failure._tag, "MineSkinError");
      assert.equal(outcome.failure.jobId, "job");
      assert.equal(outcome.failure.code, "job_timeout");
      assert.equal(methods.filter((method) => method === "POST").length, 1);
      assert.ok(methods.length > 2);
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "MineSkin failures without a message report the response status",
  () =>
    Effect.gen(function* () {
      serve(() =>
        Promise.resolve(Response.json({ success: false }, { status: 403 })),
      );
      yield* Effect.promise(() =>
        assert.rejects(runHttpEffect(fetchCapeSupportEffect("test-key")), {
          messageKey: "errors.mineskinStatus",
          message: "MineSkin could not process the request (status 403).",
        }),
      );
    }),
);

effectTest(
  "queue reads retry transient failures without resubmitting the upload",
  () =>
    Effect.gen(function* () {
      const responses: (() => Promise<Response>)[] = [
        () =>
          Promise.resolve(
            Response.json({ job: { id: "job", status: "waiting" } }),
          ),
        () =>
          Promise.resolve(Response.json({ success: false }, { status: 503 })),
        () => failedRequest(new TypeError("Network down")),
        () =>
          Promise.resolve(Response.json({ success: false }, { status: 429 })),
        () =>
          Promise.resolve(
            Response.json({ job: { id: "job", status: "completed" }, skin }),
          ),
      ];
      const methods: (string | undefined)[] = [];
      const result = yield* Effect.gen(function* () {
        const upload = yield* Effect.forkChild(
          uploadMineSkinFileEffect({ file, variant: "classic" }),
        );
        // Poll interval, then retries after 1, 2, and 4 seconds.
        yield* TestClock.adjust(1000);
        assert.equal(methods.length, 2);
        yield* TestClock.adjust(1000);
        assert.equal(methods.length, 3);
        yield* TestClock.adjust(2000);
        assert.equal(methods.length, 4);
        yield* TestClock.adjust(4000);
        return yield* Fiber.join(upload);
      }).pipe(
        withFetch({
          fetch: (_url, init) => {
            methods.push(init?.method);
            const next = responses.shift();
            assert.ok(next, "Missing response");
            return next();
          },
        }),
      );
      assert.deepEqual(result.skin, skin);
      assert.deepEqual(methods, ["POST", "GET", "GET", "GET", "GET"]);
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "persistent queue read failures say the accepted job may still finish",
  () =>
    Effect.gen(function* () {
      for (const [failure, expectedReads, messageKey, html] of [
        // The first read plus three retries.
        [{ status: 502 }, 4, "errors.jobStatusUnavailable", false],
        // Proxy error pages are HTML, but their status is still transient.
        [{ status: 503 }, 4, "errors.jobStatusUnavailable", true],
        // A definite answer from MineSkin is not retried.
        [{ status: 404 }, 1, "errors.mineskinStatus", false],
      ] as const) {
        const methods: (string | undefined)[] = [];
        const outcome = yield* Effect.gen(function* () {
          const upload = yield* uploadMineSkinFileEffect({
            file,
            variant: "classic",
          }).pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust(60_000);
          return yield* Fiber.join(upload);
        }).pipe(
          withFetch({
            fetch: (_url, init) => {
              methods.push(init?.method);
              return Promise.resolve(
                methods.length === 1
                  ? Response.json({ job: { id: "job", status: "waiting" } })
                  : html
                    ? new Response("<html>Service unavailable</html>", failure)
                    : Response.json({ success: false }, failure),
              );
            },
          }),
        );
        assert.ok(Result.isFailure(outcome));
        assert.equal(outcome.failure.messageKey, messageKey);
        assert.equal(methods.filter((method) => method === "POST").length, 1);
        assert.equal(methods.length, 1 + expectedReads);
      }
    }),
  { layer: fakeFetchLayer, testServices: true },
);

effectTest(
  "a proxy lookup keeps the accepted job across transient failures but clears it at a terminal response",
  () =>
    Effect.gen(function* () {
      for (const [status, body, id, code] of [
        [
          200,
          { job: { id: "existing", status: "waiting" }, skin: null },
          "existing",
          "job_pending",
        ],
        [
          429,
          { code: "mineskin_rate_limited", error: "Limit" },
          "existing",
          "mineskin_rate_limited",
        ],
        [
          503,
          { code: "upload_busy", error: "Busy" },
          "existing",
          "upload_busy",
        ],
        [
          502,
          { code: "mineskin_error", error: "Temporary" },
          "existing",
          "mineskin_error",
        ],
        [
          502,
          { code: "mineskin_error", jobFailed: true, error: "Failed" },
          undefined,
          "job_failed",
        ],
        [
          404,
          { code: "job_not_found", error: "Unknown" },
          undefined,
          "job_not_found",
        ],
      ] as const) {
        const error = yield* Effect.flip(
          checkMineSkinJobEffect("existing", {
            useCapeProxy: true,
            apiKey: "unused",
          }),
        ).pipe(
          withFetch({
            fetch: (url, init) => {
              assert.equal(
                url instanceof Request ? url.url : url.toString(),
                "https://axolotl.skinsrestorer.net/mineskin/jobs/existing",
              );
              assert.equal(init?.method, "GET");
              assert.ok(!new Headers(init.headers).has("Authorization"));
              return Promise.resolve(
                Response.json(body, {
                  status,
                  headers: { "retry-after": "9" },
                }),
              );
            },
          }),
        );
        assert.equal(error._tag, "MineSkinError");
        assert.equal(error.jobId, id);
        assert.equal(error.code, code);
        if (status === 429 || status === 503)
          assert.equal(error.retryAfterSeconds, 9);
      }
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "untrusted IDs and codes cannot select a route or produce arbitrary failure categories",
  () =>
    Effect.gen(function* () {
      const invalid = yield* Effect.flip(
        checkMineSkinJobEffect("../skins", { useCapeProxy: true }),
      );
      assert.equal(invalid._tag, "MineSkinError");
      assert.equal(invalid.code, "invalid_job_id");
      for (const delay of [
        "-1",
        "1.5",
        "9 seconds",
        "1e4",
        "99999999999999999999",
      ]) {
        const error = yield* Effect.flip(
          uploadMineSkinFileEffect({
            file,
            variant: "classic",
            useCapeProxy: true,
          }),
        ).pipe(
          withFetch({
            fetch: () =>
              Promise.resolve(
                Response.json(
                  {
                    code: "custom",
                    error: "Provider detail",
                    jobId: "../skins",
                  },
                  { status: 503, headers: { "Retry-After": delay } },
                ),
              ),
          }),
        );
        assert.equal(error._tag, "MineSkinError");
        assert.equal(error.code, undefined);
        assert.equal(error.jobId, undefined);
        assert.equal(error.message, "Provider detail");
        assert.equal(error.retryAfterSeconds, undefined);
      }
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "a protected direct lookup reads the completed result with the original key and no file",
  () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const found = yield* checkMineSkinJobEffect("direct", {
        apiKey: "mine",
      }).pipe(
        withFetch({
          fetch: (url, init) => {
            urls.push(url instanceof Request ? url.url : url.toString());
            assert.equal(init?.method, "GET");
            assert.equal(
              new Headers(init.headers).get("Authorization"),
              "Bearer mine",
            );
            return Promise.resolve(
              Response.json(
                urls.length === 1
                  ? {
                      job: {
                        id: "direct",
                        status: "completed",
                        result: "result-id",
                      },
                    }
                  : { skin },
              ),
            );
          },
        }),
      );
      assert.deepEqual(found.skin, skin);
      assert.deepEqual(urls, [
        "https://api.mineskin.org/v2/queue/direct",
        "https://api.mineskin.org/v2/skins/result-id",
      ]);
    }),
  { layer: fakeFetchLayer },
);

effectTest(
  "a direct queue rate limit with Retry-After stops exponential retries and keeps the job",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const { calls: requests, result } = uploadInVirtualTime(
        { file, variant: "classic" },
        () =>
          ++calls === 1
            ? Response.json({ job: { id: "slow", status: "waiting" } })
            : new Response("Busy", {
                status: 429,
                headers: { "Retry-After": "60" },
              }),
      );
      const error = yield* Effect.flip(result);
      assert.equal(error._tag, "MineSkinError");
      assert.equal(error.jobId, "slow");
      assert.equal(error.retryAfterSeconds, 60);
      assert.equal(requests.length, 2);
    }),
  { layer: fakeFetchLayer, testServices: true },
);
