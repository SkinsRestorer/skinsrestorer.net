import type { MessageKey } from "@/lib/messages";

import { useAtomSet } from "@effect/atom-react";
import { useForm, useSelector } from "@tanstack/react-form";
import { Clock, Effect, Record as Rec } from "effect";
import { Atom } from "effect/reactivity";
import { analytics } from "@/lib/analytics";
import { browserMillis, newBrowserId } from "@/lib/browser-runtime";
import { useLatestEffect } from "@/lib/hooks/use-latest-effect";
import { appRuntime } from "@/lib/atom-runtime";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect";
import { useCapeAccess } from "@/lib/hooks/use-cape-access";
import { useStudioGeneration } from "@/lib/hooks/use-studio-generation";
import { useT } from "@/lib/i18n-react";
import type { MineSkinUploadOptions, MineSkinCape } from "@/lib/mineskin";
import type { SkinVariant } from "@/lib/skin";
import type { GenerationInput, SelectedSkin } from "@/lib/skin-selection";
import {
  fixedPurpose,
  type StudioEntry,
  type StudioPurpose,
} from "@/lib/studio";
import type { StudioGeneration } from "@/lib/studio-generation";
import {
  defaultStudioOptions,
  NO_CAPE_VALUE,
  normalizeStudioOptions,
  studioOptionErrors,
  uploadRoute,
  type StudioOptions,
} from "@/lib/studio-options";

interface Submission {
  readonly generation: StudioGeneration;
  readonly release: () => void;
  readonly requestId: string;
  readonly operation:
    | "upload"
    | "resubmit"
    | "check_status"
    | "retry_without_cape";
  readonly withoutCape: boolean;
  readonly input: GenerationInput;
  readonly upload: MineSkinUploadOptions;
  readonly method: ReturnType<typeof normalizeStudioOptions>["method"];
  readonly entry: StudioEntry;
  readonly fromEditor: boolean;
}

/**
 * Upload one submission and measure the funnel. It stays alive, so leaving
 * the page still reports the stopped upload.
 */
const submitAtom = Atom.keepAlive(
  appRuntime.fn(
    Effect.fn("StudioCommandForm.submit")(
      function* (submission: Submission) {
        const { generation, input, upload } = submission;
        const started = yield* Clock.currentTimeMillis;
        const { operation, requestId, withoutCape } = submission;
        const finished = yield* operation === "check_status"
          ? generation.check(input, upload)
          : generation.generate(input, upload, { requestId, withoutCape });
        const state = generation.for(input);
        const outcome =
          finished && (state.status === "done" || state.status === "failed")
            ? state.status
            : "stopped";
        const ended = yield* Clock.currentTimeMillis;
        void analytics.capture("skin_command_generated", {
          failure_kind:
            finished && state.status === "failed" ? state.kind : null,
          request_id: requestId,
          operation,
          requested_cape: input.capeUuid !== NO_CAPE_VALUE,
          route: upload.useCapeProxy
            ? "axolotl"
            : upload.apiKey
              ? "mineskin_key"
              : "mineskin_anonymous",
          outcome,
          command: input.purpose,
          method: submission.method,
          cape: upload.capeUuid !== undefined,
          page: submission.entry,
          duration_ms: Math.round(ended - started),
        });
        if (submission.fromEditor && outcome === "done")
          void analytics.capture("editor_handoff_completed", {
            target: input.purpose === "createcustom" ? "generator" : "upload",
          });
      },
      (effect, submission) =>
        Effect.ensuring(effect, Effect.sync(submission.release)),
    ),
    { concurrent: true },
  ),
);

/** The deadline guards submission even when the browser throttles the display timer. */
function useRetryCountdown(deadline: number | undefined) {
  const timer = useLatestEffect();
  const [tick, setTick] = useState(browserMillis);
  useEffect(() => {
    if (deadline)
      timer.run(
        Effect.gen(function* () {
          for (;;) {
            const now = yield* Clock.currentTimeMillis;
            setTick(now);
            if (now >= deadline) return;
            yield* Effect.sleep(Math.min(1000, deadline - now));
          }
        }),
      );
    return timer.cancel;
  }, [deadline, timer]);
  return deadline ? Math.max(0, Math.ceil((deadline - tick) / 1000)) : 0;
}

/**
 * The options form of the selected skin's command and its generation.
 * Nothing uploads before the user submits, and a failure is never sent
 * again on its own.
 */
export function useStudioCommandForm(props: {
  readonly entry: StudioEntry;
  readonly intent: StudioPurpose | undefined;
  /** The checked file to send, or null while there is none. */
  readonly file: File | null;
  readonly variant: SkinVariant;
  readonly current: SelectedSkin | null;
  /** A gallery skin that is still opening. */
  readonly pendingGallery: string | undefined;
}) {
  const t = useT();
  const { current, pendingGallery } = props;
  const generation = useStudioGeneration();
  const fixed = fixedPurpose(props.entry, props.intent);
  const purposeRef = useRef<StudioPurpose>("skin-url");
  const runSubmit = useAtomSet(submitAtom, { mode: "promise" });
  const submitRef = useRef<(options: StudioOptions) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const form = useForm({
    defaultValues: defaultStudioOptions,
    validators: {
      onChange: ({ value }) => optionErrors(value),
      onSubmit: ({ value }) => optionErrors(value),
    },
    onSubmit: ({ value }) => submitRef.current(value),
  });
  function optionErrors(value: StudioOptions) {
    const fields = studioOptionErrors(value, purposeRef.current);
    return Rec.isEmptyReadonlyRecord<string, MessageKey>(fields)
      ? undefined
      : { fields };
  }
  const options = useSelector(form.store, (formState) => formState.values);
  const submitting = useSelector(
    form.store,
    (formState) => formState.isSubmitting,
  );
  const submitted = useSelector(
    form.store,
    (formState) => formState.submissionAttempts > 0,
  );
  const purpose = fixed ?? options.purpose;
  const capes = useCapeAccess({ keyRequired: options.method === "mineskin" });
  useIsomorphicLayoutEffect(() => {
    purposeRef.current = purpose;
  }, [purpose]);
  // A fixed purpose changes which checks apply.
  useEffect(() => {
    void form.validate("change");
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The validators read `purpose` through a ref.
  }, [form, purpose]);

  // Generation: the input is everything the result depends on.
  const normalized = normalizeStudioOptions(options, purpose);
  const input: GenerationInput | null = props.file
    ? {
        purpose,
        file: props.file,
        variant: props.variant,
        method: normalized.method,
        capeUuid: normalized.capeUuid,
        name: normalized.name,
      }
    : null;
  const shown = generation.for(input);
  const retrySeconds = useRetryCountdown(
    shown.status === "failed" ? shown.retryAt : undefined,
  );
  const retryList = capes.retryList;
  const rejected =
    shown.status === "failed" &&
    shown.kind === "unsupported_cape" &&
    options.method === "axolotl"
      ? shown
      : undefined;
  useEffect(() => {
    if (rejected) retryList();
  }, [rejected, retryList]);
  // A grant belongs to one key. A temporary list failure or a rejected cape
  // must leave the design intact until the visitor chooses a replacement.
  const keyMissing =
    options.method === "mineskin" &&
    capes.status !== "granted" &&
    capes.status !== "loading";
  const [pickedCape, setPickedCape] = useState<MineSkinCape>();
  const currentCape = capes.supportedCapes.find(
    (cape) => cape.uuid === options.capeUuid,
  );
  const designCape =
    currentCape ??
    (pickedCape?.uuid === options.capeUuid ? pickedCape : undefined);
  const missingCape =
    options.capeUuid !== NO_CAPE_VALUE &&
    capes.listStatus === "ready" &&
    !currentCape;
  const capeRemoval: MessageKey | undefined =
    options.capeUuid === NO_CAPE_VALUE
      ? undefined
      : keyMissing
        ? "studio.capeRemovedOfficialNeedsKey"
        : options.method === "mineskin" &&
            capes.status === "granted" &&
            missingCape
          ? "studio.capeRemovedNotOffered"
          : undefined;
  useEffect(() => {
    if (!capeRemoval) return;
    form.setFieldValue("capeUuid", NO_CAPE_VALUE);
    toast.info(t(capeRemoval));
  }, [form, t, capeRemoval]);
  useIsomorphicLayoutEffect(
    () => () => {
      generation.clear();
    },
    [generation, normalized.apiKey],
  );
  const nameInvalid =
    studioOptionErrors(options, purpose).customName !== undefined;
  // Any change to the inputs stops waiting for a pending upload.
  /* oxlint-disable react/exhaustive-effect-dependencies -- Each listed input ends the wait for the previous upload. */
  useEffect(
    () => () => {
      generation.cancel();
    },
    [
      generation,
      purpose,
      props.file,
      props.variant,
      normalized.method,
      normalized.capeUuid,
      normalized.apiKey,
      normalized.name,
    ],
  );
  /* oxlint-enable react/exhaustive-effect-dependencies */

  // The options show only for a selected skin, so no hint asks for one.
  const generateHint: MessageKey | undefined = !current
    ? undefined
    : pendingGallery || current.status === "checking"
      ? "studio.openingSkin"
      : current.status === "invalid"
        ? "studio.chooseUsableSkin"
        : nameInvalid
          ? "studio.fixSkinNameFirst"
          : shown.status === "pending"
            ? shown.checking
              ? "studio.checkingJob"
              : "studio.uploadingTakesMoment"
            : shown.status === "done" && !shown.withoutCape
              ? "studio.changeOptionsNewCommand"
              : undefined;

  // The button submits the native form, so Enter in a field works too.
  // Nothing uploads before this, and a failure is never sent again on its own.
  const inFlight = useRef(false);
  const submit = (
    value: StudioOptions,
    action?: "retry_without_cape" | "resubmit",
  ) => {
    if (!input || pendingGallery || inFlight.current || nameInvalid)
      return Promise.resolve();
    const chosen = normalizeStudioOptions(value, purpose);
    const exact: GenerationInput = {
      ...input,
      method: chosen.method,
      name: chosen.name,
      capeUuid: chosen.capeUuid,
    };
    const previous = generation.for(exact);
    if (
      previous.status === "pending" ||
      (previous.status === "done" && !previous.withoutCape)
    )
      return Promise.resolve();
    if (
      previous.status === "failed" &&
      previous.retryAt &&
      previous.retryAt > browserMillis()
    )
      return Promise.resolve();

    const operation =
      action ??
      (previous.status === "failed" && previous.jobId
        ? "check_status"
        : previous.status === "idle"
          ? "upload"
          : "resubmit");
    const withoutCape =
      operation === "retry_without_cape" ||
      (previous.status === "failed" &&
        previous.withoutCape &&
        (operation === "check_status" || action === "resubmit"));
    if (!withoutCape && operation !== "check_status" && missingCape)
      return Promise.resolve();
    const route = uploadRoute(
      withoutCape ? { ...chosen, capeUuid: NO_CAPE_VALUE } : chosen,
    );
    inFlight.current = true;
    return runSubmit({
      release: () => {
        inFlight.current = false;
      },
      generation,
      input: exact,
      requestId:
        previous.status === "idle" ? newBrowserId() : previous.requestId,
      withoutCape,
      operation,
      upload: {
        file: exact.file,
        variant: exact.variant,
        name: exact.name || undefined,
        ...route,
      },
      method: chosen.method,
      entry: props.entry,
      fromEditor: current?.origin === "editor",
    });
  };

  useIsomorphicLayoutEffect(() => {
    submitRef.current = submit;
  });

  const chooseCape = (value: string) => {
    if (
      value !== NO_CAPE_VALUE &&
      options.method === "mineskin" &&
      !capes.keyGranted
    ) {
      toast.warning(t("studio.enterVerifyApiKeyBeforeSelectingCape"));
      return;
    }
    setPickedCape(capes.supportedCapes.find((cape) => cape.uuid === value));
    form.setFieldValue("capeUuid", value);
  };

  return {
    form,
    fixed,
    purpose,
    options,
    submitting,
    submitted,
    capes,
    /** The chosen cape's image, for the 3D view. */
    capeUrl: designCape?.url,
    missingCapeName: missingCape ? designCape?.alias : undefined,
    input,
    pendingGallery,
    shown,
    nameInvalid,
    generateHint,
    chooseCape,
    retrySeconds,
    missingCape,
    retryWithoutCape: () => submit(options, "retry_without_cape"),
    resubmit: () => submit(options, "resubmit"),
    /** "Stop waiting": stop waiting for the pending upload. */
    stopWaiting: () => {
      generation.cancel();
    },
  };
}

export type StudioCommandForm = ReturnType<typeof useStudioCommandForm>;
