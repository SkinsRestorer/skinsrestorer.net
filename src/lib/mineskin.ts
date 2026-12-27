import { messageFields } from "./messages";
import { messageKeySchema, messageValuesSchema } from "./messages/schema";
import { Effect, Schedule, Schema } from "effect";
import { HttpBody, HttpClientRequest } from "effect/http";
import { HttpError, type HttpReadOptions, readHttpJson } from "./effect-http";
import type { SkinVariant } from "./skin";
import { ensureHttpsTextureUrl } from "./textures";

const MINESKIN_API_BASE_URL = "https://api.mineskin.org/v2";
const AXOLOTL_API_BASE_URL = "https://axolotl.skinsrestorer.net/mineskin";
const MINESKIN_USER_AGENT = "SkinsRestorer-Generator/1.0";
// Axolotl answers only after MineSkin generated the skin.
const AXOLOTL_UPLOAD_TIMEOUT_MS = 90_000;
// Polling stops here. The queued job can still finish on MineSkin.
const MINESKIN_JOB_DEADLINE = "2 minutes";
const MINESKIN_POLL_INTERVAL = "1 second";
// Job reads are idempotent, so transient failures retry after 1, 2, and 4 s.
const MINESKIN_POLL_RETRIES = 3;
const errorsSchema = Schema.Struct({
  message: Schema.optional(Schema.String),
}).pipe(Schema.Array, Schema.optional);
const skinSchema = Schema.Struct({
  uuid: Schema.String,
  url: Schema.optional(Schema.String),
  name: Schema.String.pipe(Schema.NullOr, Schema.optional),
  texture: Schema.Struct({
    data: Schema.Struct({ value: Schema.String, signature: Schema.String }),
  }),
});
const jobSchema = Schema.optional(
  Schema.Struct({
    id: Schema.String,
    status: Schema.Literals([
      "unknown",
      "waiting",
      "active",
      "processing",
      "completed",
      "failed",
    ]),
    result: Schema.String.pipe(Schema.NullOr, Schema.optional),
  }),
);
// Only stable provider codes are allowed into UI decisions or analytics.
const jobIdSchema = Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/u));
const isJobId = Schema.is(jobIdSchema);
const codeSchema = Schema.Literals([
  "invalid_upload",
  "skin_rejected",
  "unsupported_cape",
  "payload_too_large",
  "invalid_job_id",
  "job_not_found",
  "job_timeout",
  "mineskin_error",
  "mineskin_rate_limited",
  "upload_busy",
  "not_configured",
  "upload_timeout",
  "upload_body_timeout",
  "service_unavailable",
  "too_many_requests",
  "job_failed",
  "job_pending",
]);
const isCode = Schema.is(codeSchema);

const responseSchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  success: Schema.optional(Schema.Boolean),
  errors: errorsSchema,
  job: jobSchema,
  skin: Schema.optional(
    Schema.Union([skinSchema, Schema.Literal(false), Schema.Null]),
  ),
});
// Axolotl waits for completion and returns only an opaque URL.
const axolotlSkinSchema = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
});
const axolotlResponseSchema = Schema.Struct({
  jobId: Schema.optional(Schema.String),
  jobFailed: Schema.optional(Schema.Boolean),
  code: Schema.optional(Schema.String),
  job: jobSchema,
  error: Schema.optional(Schema.String),
  success: Schema.optional(Schema.Boolean),
  errors: errorsSchema,
  skin: axolotlSkinSchema.pipe(Schema.NullOr, Schema.optional),
});
const capeSchema = Schema.Struct({
  uuid: Schema.String,
  alias: Schema.String,
  url: Schema.String,
  supported: Schema.optional(Schema.Boolean),
});
const capesSchema = Schema.Struct({
  success: Schema.optional(Schema.Boolean),
  errors: errorsSchema,
  capes: capeSchema.pipe(Schema.Array, Schema.optional),
});
const grantsSchema = Schema.Struct({
  success: Schema.optional(Schema.Boolean),
  errors: errorsSchema,
  grants: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type MineSkinCape = typeof capeSchema.Type;

type MineSkinResponse = typeof responseSchema.Type;
// A command needs either the direct signed texture or the proxy URL.
export interface MineSkinCompletedResponse {
  success?: boolean | undefined;
  skin: typeof skinSchema.Type | typeof axolotlSkinSchema.Type;
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class MineSkinError extends Schema.TaggedError<
  MineSkinError,
  { readonly brand: unique symbol }
>()("MineSkinError", {
  reason: Schema.Literals(["request", "job", "result"]),
  code: Schema.optional(codeSchema),
  jobId: Schema.optional(jobIdSchema),
  retryAfterSeconds: Schema.optional(Schema.Finite),
  message: Schema.String,
  status: Schema.optional(Schema.Finite),
  messageKey: Schema.optional(messageKeySchema),
  messageValues: Schema.optional(messageValuesSchema),
}) {}

function createMineSkinHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": MINESKIN_USER_AGENT };
  const key = apiKey?.trim();
  if (key)
    headers["Authorization"] = key.startsWith("Bearer ")
      ? key
      : `Bearer ${key}`;
  return headers;
}

interface MineSkinBody {
  success?: boolean | undefined;
  errors?: readonly { message?: string | undefined }[] | undefined;
  error?: string | undefined;
  code?: string | undefined;
  jobId?: string | undefined;
  jobFailed?: boolean | undefined;
}

function mineSkinRequest<A extends MineSkinBody>(
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  options?: HttpReadOptions,
) {
  return readHttpJson(request, schema, options).pipe(
    Effect.flatMap((response) => {
      const body = response.data;
      const detail = body.error ?? body.errors?.[0]?.message;
      const code = body.jobFailed
        ? "job_failed"
        : isCode(body.code)
          ? body.code
          : undefined;
      if (
        response.data.error ||
        !response.ok ||
        response.data.success === false
      )
        return Effect.fail(
          MineSkinError.make({
            reason: "request",
            status: response.status,
            code,
            ...(isJobId(body.jobId) &&
              code !== "job_failed" && { jobId: body.jobId }),
            retryAfterSeconds: response.retryAfterSeconds,
            ...(detail !== undefined
              ? { message: detail }
              : messageFields("errors.mineskinStatus", {
                  status: response.status,
                })),
          }),
        );
      return Effect.succeed(response.data);
    }),
  );
}

/**
 * An upload that times out may already be accepted, so the error says so
 * instead of inviting a blind resubmit.
 */
function mineSkinUpload<A extends MineSkinBody>(
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  options?: HttpReadOptions,
) {
  return mineSkinRequest(request, schema, options).pipe(
    Effect.mapError((error) =>
      error._tag === "HttpError" && error.reason === "timeout"
        ? HttpError.make({
            reason: "timeout",
            ...messageFields("errors.uploadTimedOut"),
          })
        : error,
    ),
  );
}

const isTransientStatus = (status: number | undefined) =>
  status !== undefined && (status === 429 || status >= 500);

/**
 * Network failures, timeouts, rate limits, and server errors can pass. A proxy
 * often answers a 502 or 503 with an HTML page, which fails JSON decoding.
 */
function isTransientPollError(error: HttpError | MineSkinError): boolean {
  if (error._tag === "HttpError")
    return error.reason === "response" ? isTransientStatus(error.status) : true;
  return error.reason === "request" && isTransientStatus(error.status);
}

/**
 * Read the state of an accepted job. Transient failures retry, since the read
 * is idempotent. When they persist, the error says the job may still finish
 * instead of inviting a second upload.
 */
function readMineSkinJob(url: string, headers: Record<string, string>) {
  return mineSkinRequest(
    HttpClientRequest.get(url, { headers }),
    responseSchema,
  ).pipe(
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: MINESKIN_POLL_RETRIES,
      while: (error) => !error.retryAfterSeconds && isTransientPollError(error),
    }),
    Effect.mapError((error) =>
      isTransientPollError(error)
        ? MineSkinError.make({
            reason: "job",
            status: error.status,
            retryAfterSeconds: error.retryAfterSeconds,
            ...messageFields("errors.jobStatusUnavailable"),
          })
        : error,
    ),
  );
}

export interface MineSkinUploadOptions {
  file: File;
  variant: SkinVariant;
  name?: string | undefined;
  capeUuid?: string | undefined;
  apiKey?: string | undefined;
  useCapeProxy?: boolean;
  onQueued?: (jobId: string) => void;
}

/** Poll an existing job. It never submits the upload again. */
const pollMineSkinJob = Effect.fn("MineSkin.pollJob")(function* (
  queued: MineSkinResponse,
  headers: Record<string, string>,
) {
  let data = queued;
  for (;;) {
    if (data.job?.status === "failed")
      return yield* MineSkinError.make({
        reason: "job",
        code: "job_failed",
        ...messageFields("errors.jobIncomplete"),
      });
    if (data.skin) return { ...data, skin: data.skin };
    if (!data.job)
      return yield* MineSkinError.make({
        reason: "job",
        ...messageFields("errors.jobMissing"),
      });
    if (data.job.status === "completed") {
      if (data.job.result) {
        const result = yield* readMineSkinJob(
          `${MINESKIN_API_BASE_URL}/skins/${encodeURIComponent(data.job.result)}`,
          headers,
        );
        if (result.skin) return { ...data, skin: result.skin };
      }
      return yield* MineSkinError.make({
        reason: "result",
        ...messageFields("errors.resultMissing"),
      });
    }
    const jobUrl = `${MINESKIN_API_BASE_URL}/queue/${encodeURIComponent(data.job.id)}`;
    yield* Effect.sleep(MINESKIN_POLL_INTERVAL);
    data = yield* readMineSkinJob(jobUrl, headers);
  }
});

// A failed status read says nothing about the outcome of an accepted job.
// Keep its reference unless the provider confirms a terminal result.
function retainJob(
  error: MineSkinError | HttpError,
  jobId: string | undefined,
) {
  if (!isJobId(jobId) || error.status === 404 || error.status === 400)
    return error;
  if (error._tag === "MineSkinError") {
    if (
      error.code === "job_failed" ||
      error.code === "job_not_found" ||
      error.code === "invalid_job_id" ||
      error.reason === "result"
    )
      return error;
    const {
      reason,
      code,
      message,
      messageKey,
      messageValues,
      status,
      retryAfterSeconds,
    } = error;
    return MineSkinError.make({
      reason,
      code,
      message,
      messageKey,
      messageValues,
      status,
      retryAfterSeconds,
      jobId,
    });
  }
  return MineSkinError.make({
    reason: "job",
    jobId,
    status: error.status,
    retryAfterSeconds: error.retryAfterSeconds,
    code: error.reason === "timeout" ? "job_timeout" : undefined,
    ...messageFields("errors.jobStatusUnavailable"),
  });
}

function pendingJob(jobId: string) {
  return MineSkinError.make({
    reason: "job",
    code: "job_pending",
    jobId,
    retryAfterSeconds: 1,
    ...messageFields("errors.jobPending"),
  });
}

/** One status read. This operation never has access to a file or posts a form. */
export const checkMineSkinJobEffect = Effect.fn("MineSkin.checkJob")(function* (
  jobId: string,
  route: Pick<MineSkinUploadOptions, "useCapeProxy" | "apiKey">,
) {
  if (!isJobId(jobId))
    return yield* MineSkinError.make({
      reason: "job",
      code: "invalid_job_id",
      ...messageFields("errors.jobMissing"),
    });
  const proxy = route.useCapeProxy;
  const url = proxy
    ? `${AXOLOTL_API_BASE_URL}/jobs/${jobId}`
    : `${MINESKIN_API_BASE_URL}/queue/${jobId}`;
  const headers = createMineSkinHeaders(proxy ? undefined : route.apiKey);
  const request = HttpClientRequest.get(url, { headers });
  const keepId = Effect.mapError((error: HttpError | MineSkinError) =>
    retainJob(error, jobId),
  );
  const data = proxy
    ? yield* mineSkinRequest(request, axolotlResponseSchema).pipe(keepId)
    : yield* mineSkinRequest(request, responseSchema).pipe(keepId);
  if (data.job && data.job.id !== jobId)
    return yield* MineSkinError.make({
      reason: "job",
      jobId,
      ...messageFields("errors.jobStatusUnavailable"),
    });
  if (data.job?.status === "failed")
    return yield* MineSkinError.make({
      reason: "job",
      code: "job_failed",
      ...messageFields("errors.jobIncomplete"),
    });
  if (data.skin) return { skin: data.skin };
  if (!data.job)
    return yield* MineSkinError.make({
      reason: "job",
      jobId,
      ...messageFields("errors.jobStatusUnavailable"),
    });
  if (data.job.status !== "completed") return yield* pendingJob(jobId);
  if (!proxy && data.job.result) {
    const found = yield* readMineSkinJob(
      `${MINESKIN_API_BASE_URL}/skins/${encodeURIComponent(data.job.result)}`,
      headers,
    ).pipe(Effect.mapError((error) => retainJob(error, jobId)));
    if (found.skin) return { skin: found.skin };
  }
  return yield* MineSkinError.make({
    reason: "result",
    ...messageFields("errors.resultMissing"),
  });
});

/** Submit once, then poll the existing job. Interruption never resubmits an upload. */
export const uploadMineSkinFileEffect = Effect.fn("MineSkin.upload")(
  function* ({
    file,
    variant,
    name,
    capeUuid,
    apiKey,
    useCapeProxy = false,
    onQueued,
  }: MineSkinUploadOptions) {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("variant", variant);
    if (name) formData.append("name", name);
    if (capeUuid) formData.append(useCapeProxy ? "capeUuid" : "cape", capeUuid);
    const headers = createMineSkinHeaders(useCapeProxy ? undefined : apiKey);
    if (useCapeProxy) {
      const data = yield* mineSkinUpload(
        HttpClientRequest.post(`${AXOLOTL_API_BASE_URL}/skins`, {
          headers,
          body: HttpBody.formData(formData),
        }),
        axolotlResponseSchema,
        { timeoutMs: AXOLOTL_UPLOAD_TIMEOUT_MS },
      );
      if (
        !data.skin &&
        data.job &&
        isJobId(data.job.id) &&
        data.job.status !== "completed" &&
        data.job.status !== "failed"
      )
        return yield* pendingJob(data.job.id);
      if (data.job?.status === "failed")
        return yield* MineSkinError.make({
          reason: "job",
          code: "job_failed",
          ...messageFields("errors.jobIncomplete"),
        });
      if (!data.skin)
        return yield* MineSkinError.make({
          reason: "result",
          ...messageFields("errors.resultMissing"),
        });
      return { ...data, skin: data.skin };
    }
    const queued = yield* mineSkinUpload(
      HttpClientRequest.post(`${MINESKIN_API_BASE_URL}/queue`, {
        headers,
        body: HttpBody.formData(formData),
      }),
      responseSchema,
    );
    if (isJobId(queued.job?.id) && !queued.skin) onQueued?.(queued.job.id);
    return yield* pollMineSkinJob(queued, headers).pipe(
      Effect.timeoutOrElse({
        duration: MINESKIN_JOB_DEADLINE,
        orElse: () =>
          Effect.fail(
            MineSkinError.make({
              reason: "job",
              code: "job_timeout",
              ...messageFields("errors.jobTimedOut"),
            }),
          ),
      }),
      Effect.mapError((error) => retainJob(error, queued.job?.id)),
    );
  },
);

/** Use the proxy's own grant and catalog for uploads it will receive. */
export const fetchAxolotlCapesEffect = Effect.fn("MineSkin.proxyCapes")(
  function* () {
    const data = yield* mineSkinRequest(
      HttpClientRequest.get(`${AXOLOTL_API_BASE_URL}/cape-support`, {
        headers: createMineSkinHeaders(),
      }),
      Schema.Struct({
        hasCapeGrant: Schema.Boolean,
        capes: Schema.Array(capeSchema),
        error: Schema.optional(Schema.String),
      }),
    );
    if (!data.hasCapeGrant) return [];
    return data.capes.map((cape): MineSkinCape => ({
      uuid: cape.uuid,
      alias: cape.alias,
      url: ensureHttpsTextureUrl(cape.url) ?? cape.url,
      supported: true,
    }));
  },
);

const fetchMineSkinCapeGrantEffect = Effect.fn("MineSkin.capeGrant")(function* (
  apiKey: string,
) {
  const data = yield* mineSkinRequest(
    HttpClientRequest.get(`${MINESKIN_API_BASE_URL}/me`, {
      headers: createMineSkinHeaders(apiKey),
    }),
    grantsSchema,
  );
  return Boolean(data.grants?.["capes"]);
});
export const fetchMineSkinSupportedCapesEffect = Effect.fn(
  "MineSkin.supportedCapes",
)(function* (apiKey?: string) {
  const data = yield* mineSkinRequest(
    HttpClientRequest.get(`${MINESKIN_API_BASE_URL}/capes`, {
      headers: createMineSkinHeaders(apiKey),
    }),
    capesSchema,
  );
  return (data.capes ?? [])
    .filter((cape) => cape.supported)
    .map((cape): MineSkinCape => ({
      uuid: cape.uuid,
      alias: cape.alias,
      url: ensureHttpsTextureUrl(cape.url) ?? cape.url,
      supported: true,
    }));
});
export const fetchCapeSupportEffect = Effect.fn("MineSkin.capeSupport")(
  function* (apiKey: string) {
    const hasCapeGrant = yield* fetchMineSkinCapeGrantEffect(apiKey);
    return {
      hasCapeGrant,
      capes: hasCapeGrant
        ? yield* fetchMineSkinSupportedCapesEffect(apiKey)
        : [],
    };
  },
);
