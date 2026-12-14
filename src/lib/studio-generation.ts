import { errorMessage, type Message } from "@/lib/messages";
import { Effect } from "effect";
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

export type GenerationState =
  | { readonly status: "idle" }
  | { readonly status: "pending"; readonly input: GenerationInput }
  | {
      readonly status: "done";
      readonly input: GenerationInput;
      readonly result: GenerationResult;
    }
  | {
      readonly status: "failed";
      readonly input: GenerationInput;
      readonly message: Message;
    };

type UploadError = Effect.Error<ReturnType<typeof uploadMineSkinFileEffect>>;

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
  generate(input: GenerationInput, options: MineSkinUploadOptions) {
    return Effect.suspend(() => {
      this.set({ status: "pending", input });
      return this.task.run(this.publish(input, options));
    });
  }

  private publish(input: GenerationInput, options: MineSkinUploadOptions) {
    return this.upload(options).pipe(
      Effect.match({
        onSuccess: (response) => {
          this.set({
            status: "done",
            input,
            result: generationResult(input, response),
          });
        },
        onFailure: (cause) => {
          this.set({
            status: "failed",
            input,
            message: errorMessage(cause),
          });
        },
      }),
    );
  }

  /** Stop waiting for the current upload and abort it. */
  cancel() {
    this.task.cancel();
    if (this.state.status === "pending") this.set({ status: "idle" });
  }
}
