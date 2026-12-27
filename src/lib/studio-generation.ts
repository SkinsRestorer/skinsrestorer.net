import {
  errorMessage,
  message,
  type Message,
  type MessageKey,
} from "@/lib/messages";
import { Effect } from "effect";
import { browserMillis, newBrowserId } from "./browser-runtime";
import { checkMineSkinJobEffect } from "./mineskin";
import type { AppServices } from "./atom-runtime";
import { LatestEffect } from "./latest-effect";
import type {
  MineSkinCompletedResponse,
  MineSkinUploadOptions,
  uploadMineSkinFileEffect,
} from "./mineskin";
import { sameGenerationInput, type GenerationInput } from "./skin-selection";
import {
  defaultSkinName,
  generatedCommand,
  textureUrlFromValue,
} from "./studio";

export interface GenerationResult {
  readonly command: string;
  /** The server URL in the command: a MineSkin URL or an Axolotl value. */
  readonly url: string;
  /** The stable textures.minecraft.net URL, when the response has one. */
  readonly textureUrl: string | null;
}

export interface Attempt {
  /** In-memory only. A status check and the result copy share this value. */
  readonly requestId: string;
  readonly withoutCape: boolean;
}

interface Recovery {
  readonly jobId: string | undefined;
  readonly retryAt: number | undefined;
  readonly kind: ReturnType<typeof failureKind>;
  readonly message: Message;
}

type Failed = Attempt &
  Recovery & {
    readonly status: "failed";
    readonly input: GenerationInput;
  };

export type GenerationState =
  | { readonly status: "idle" }
  | (Attempt & {
      readonly status: "pending";
      readonly input: GenerationInput;
      readonly checking: boolean;
    })
  | (Attempt & {
      readonly status: "done";
      readonly input: GenerationInput;
      readonly result: GenerationResult;
    })
  | Failed;

export type FailureKind = Failed["kind"];

type UploadError = Effect.Error<ReturnType<typeof uploadMineSkinFileEffect>>;

// Classify before translating. Provider text, filenames and job IDs must never
// become analytics labels.
function failureKind(error: UploadError) {
  if (error._tag === "MineSkinError" && error.code) return error.code;
  if (error.status === 429) return "mineskin_rate_limited";
  if (error.status === 413) return "payload_too_large";
  if (error.status && error.status >= 500) return "service_unavailable";
  if (error._tag === "HttpError") return error.reason;
  return error.reason === "request" ? "provider" : error.reason;
}

const recoveryMessages: Partial<Record<FailureKind, MessageKey>> = {
  job_failed: "errors.jobIncomplete",
  job_not_found: "errors.jobExpired",
  invalid_job_id: "errors.jobExpired",
  unsupported_cape: "errors.unsupportedCape",
  skin_rejected: "errors.skinRejected",
  invalid_upload: "errors.skinRejected",
  payload_too_large: "errors.skinRejected",
  upload_busy: "errors.generationBusy",
  mineskin_rate_limited: "errors.generationLimited",
  too_many_requests: "errors.generationLimited",
  upload_timeout: "errors.uploadTimedOut",
  upload_body_timeout: "errors.uploadTimedOut",
  job_pending: "errors.jobPending",
  job_timeout: "studio.jobTimeout",
  not_configured: "studio.proxyUnavailable",
};

function recovery(error: UploadError): Recovery {
  const kind = failureKind(error);
  const jobId = error._tag === "MineSkinError" ? error.jobId : undefined;
  const retryAt = error.retryAfterSeconds
    ? browserMillis() + 1000 * error.retryAfterSeconds
    : undefined;
  const key = recoveryMessages[kind];
  const detail = key
    ? message(key)
    : jobId
      ? message("studio.jobUnavailable")
      : errorMessage(error);
  return { kind, jobId, retryAt, message: detail };
}

/** Interrupting the upload aborts its request. */
export type Upload = (
  options: MineSkinUploadOptions,
) => Effect.Effect<MineSkinCompletedResponse, UploadError, AppServices>;

/** Build the command and links from a completed MineSkin response. */
export function generationResult(
  input: GenerationInput,
  response: MineSkinCompletedResponse,
): GenerationResult {
  const { skin } = response;
  const result =
    "uuid" in skin
      ? {
          url:
            skin.url === undefined || skin.url === ""
              ? `https://minesk.in/${skin.uuid}`
              : skin.url,
          textureUrl: textureUrlFromValue(skin.texture.data.value),
        }
      : { url: skin.url, textureUrl: null };
  // The server-side name never depends on MineSkin: an empty field uses the
  // same default for every method, the one the field shows as placeholder.
  const name = input.name || defaultSkinName(input.file.name);
  return {
    url: result.url,
    command: generatedCommand(
      input.purpose,
      { url: result.url, name },
      input.variant,
    ),
    textureUrl: result.textureUrl,
  };
}

/**
 * One generation at a time. A new request or `cancel` interrupts the previous
 * one and aborts its upload, and a failed upload is never sent again on its own. The state keeps
 * its input, so a view shows it only for the exact same choices.
 */
export class StudioGeneration {
  private readonly upload: Upload;
  private state: GenerationState = { status: "idle" };
  private readonly listeners = new Set<() => void>();
  private readonly task = new LatestEffect();
  private resume: Failed | undefined;

  constructor(upload: Upload) {
    this.upload = upload;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  private set(state: GenerationState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  /** The state, only when it belongs to these exact choices. */
  for(input: GenerationInput | null): GenerationState {
    const state = this.state;
    if (state.status === "idle" || !input) return { status: "idle" };
    return sameGenerationInput(state.input, input) ? state : { status: "idle" };
  }

  /**
   * Start an upload in place of the running one. The effect ends when the
   * upload ends or a newer request or `cancel` stops it.
   */
  generate(
    input: GenerationInput,
    options: MineSkinUploadOptions,
    context?: Attempt,
  ) {
    return Effect.suspend(() => {
      const attempt = context ?? {
        requestId: newBrowserId(),
        withoutCape: false,
      };
      this.resume = undefined;
      const upload = this.upload({
        ...options,
        onQueued: (jobId) => {
          this.resume = {
            status: "failed",
            input,
            ...attempt,
            jobId,
            kind: "job_pending",
            retryAt: undefined,
            message: message("errors.jobPending"),
          };
        },
      });
      return this.start(input, attempt, upload, false);
    });
  }

  /** A stopped or interrupted status read must leave the accepted job accessible. */
  check(
    input: GenerationInput,
    route: Pick<MineSkinUploadOptions, "apiKey" | "useCapeProxy">,
  ) {
    return Effect.suspend(() => {
      const current = this.for(input);
      if (current.status !== "failed" || !current.jobId)
        return Effect.succeed(false);
      if (current.retryAt && browserMillis() < current.retryAt)
        return Effect.succeed(false);
      this.resume = current;
      return this.start(
        input,
        { requestId: current.requestId, withoutCape: current.withoutCape },
        checkMineSkinJobEffect(current.jobId, route),
        true,
      );
    });
  }

  private start(
    input: GenerationInput,
    attempt: Attempt,
    operation: ReturnType<Upload>,
    checking: boolean,
  ) {
    this.set({ status: "pending", input, ...attempt, checking });
    let completed = false;
    return this.task
      .run(
        operation.pipe(
          Effect.match({
            onSuccess: (response) => {
              completed = true;
              this.resume = undefined;
              this.set({
                status: "done",
                input,
                ...attempt,
                result: generationResult(input, response),
              });
            },
            onFailure: (cause) => {
              completed = true;
              this.resume = undefined;
              this.set({
                status: "failed",
                input,
                ...attempt,
                ...recovery(cause),
              });
            },
          }),
        ),
      )
      .pipe(Effect.map(() => completed));
  }

  /** The key is kept only in the form. A job cannot move to another key. */
  clear() {
    this.cancel();
    if (this.state.status !== "idle") this.set({ status: "idle" });
  }

  /** Stop waiting. Once accepted, only a deliberate action submits again. */
  cancel() {
    this.task.cancel();
    if (this.state.status === "pending")
      this.set(this.resume ?? { status: "idle" });
    this.resume = undefined;
  }
}
