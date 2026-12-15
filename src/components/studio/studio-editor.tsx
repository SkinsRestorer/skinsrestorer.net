"use client";

import type { Message, MessageKey, Translator } from "@/lib/messages";
import { useAtomSet } from "@effect/atom-react";
import { Cause, Effect, Number } from "effect";
import { Atom } from "effect/reactivity";

import { useHotkeys, type UseHotkeyDefinition } from "@tanstack/react-hotkeys";
import { useBlocker } from "@tanstack/react-router";
import {
  Download,
  Grid3x3,
  Maximize,
  Redo2,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { analytics } from "@/lib/analytics";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { useAsRef } from "@/hooks/use-as-ref";
import {
  editorShortcuts,
  toolCommands,
  useAriaShortcuts,
  useShortcutHints,
  type EditorCommand,
} from "@/components/editor/editor-shortcuts";
import {
  HintTrigger,
  ShortcutHints,
} from "@/components/editor/editor-commands";
import { ColorControls } from "@/components/editor/color-panel";
import { toHex } from "@/components/editor/color-hex";
import { EditorToolbar } from "@/components/editor/editor-toolbar";
import {
  GRID_MIN_SCALE,
  MAX_ZOOM,
  MIN_ZOOM,
  toolLabels,
  usesMirror,
  type EditorInteraction,
} from "@/components/editor/editor-types";
import { LayerToggle, VisibleParts } from "@/components/editor/layers-panel";
import { ModelCanvas } from "@/components/editor/model-canvas";
import { PartActions } from "@/components/editor/part-actions";
import { SkinIssueAlerts } from "@/components/editor/skin-issue-alerts";
import { TextureCanvas } from "@/components/editor/texture-canvas";
import { ToolOptions } from "@/components/editor/tool-options";
import { ModelSelector } from "@/components/model-selector";
import { SaveStatus, type SaveState } from "@/components/save-status";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Toggle } from "@/components/ui/toggle";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { EditorSession, SaveResult } from "@/lib/editor-session";
import { checkSkin, repairSkin, type SkinIssueId } from "@/lib/skin-check";
import { exportSkinPng } from "@/lib/skin-document";
import type { SkinEditorStore } from "@/lib/skin-editor-store";
import {
  allPartsVisible,
  BRUSH_SIZES,
  defaultBrush,
  type FillScope,
  type PaintSettings,
  type PaintTool,
  type Rgba,
  type ShadeMode,
  type ShadeStrength,
} from "@/lib/skin-paint";
import type { PartAction } from "@/lib/skin-transform";
import { SKIN_SIZE, type SkinLayer } from "@/lib/skin-regions";
import { useT } from "@/lib/i18n-react";
import { appRuntime } from "@/lib/atom-runtime";
import { downloadSkinEffect } from "@/lib/hooks/use-skin-library";
import { useLatestEffect } from "@/lib/hooks/use-latest-effect";
import type { Job } from "@/lib/latest-effect";
import { useRecentColors } from "@/lib/hooks/use-recent-colors";
import { cn } from "@/lib/utils";

/**
 * Saves and draft writes. They run side by side and finish even when the
 * editor closes, and each starts before the handler returns.
 */
const sessionJobAtom = Atom.keepAlive(
  appRuntime.fn((job: Job) => job, { concurrent: true }),
);

/** An open menu, list, or dialog handles Escape before the editor does. */
/**
 * Encode the editor pixels as a PNG file and download it. A failure shows a
 * toast. The download finishes even when the editor closes meanwhile; a new
 * Download replaces one that is still encoding.
 */
const downloadPngAtom = Atom.keepAlive(
  appRuntime.fn(
    (request: {
      readonly pixels: Uint8ClampedArray;
      readonly name: string;
      readonly t: Translator;
    }) =>
      exportSkinPng(request.pixels).pipe(
        Effect.flatMap((bytes) =>
          downloadSkinEffect(
            new Blob([bytes], { type: "image/png" }),
            request.name,
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            void analytics.capture("editor_exported_png");
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            toast.error(
              request.t("studio.pngCouldNotMadeError", {
                error: request.t.error(Cause.squash(cause)),
              }),
            );
          }),
        ),
      ),
  ),
);

function popupOpen() {
  return !!document.querySelector(
    "[role=menu],[role=listbox],[role=dialog],[role=alertdialog]",
  );
}

/** Larger hit areas when the main pointer is a finger. */
const coarse = "pointer-coarse:size-9";

type Confirm =
  | { readonly kind: "changed" | "removed" | "leave" }
  | { readonly kind: "failed" | "draftFailed"; readonly message: Message };

// Shortcuts work on the whole page, including popups, but not while the
// user types in a field or another control already handled the key.
const run = (command: EditorCommand, action: () => void, repeat = false) =>
  editorShortcuts[command].map((hotkey): UseHotkeyDefinition => ({
    hotkey,
    callback: action,
    // Toggles need a new key press; holding a size or undo key repeats.
    options: { requireReset: !repeat },
  }));

/**
 * Edit mode of the Studio. It fills the center and options columns while the
 * library stays visible but inert. The store keeps the skin as RGBA pixels;
 * the PNG codec runs only for drafts, saves, and downloads.
 */
export default function StudioEditor(props: {
  store: SkinEditorStore;
  session: EditorSession;
  /** A new skin from Create skin, saved to the library on Save. */
  isNew: boolean;
  onSaved: (result: Extract<SaveResult, { kind: "saved" }>) => void;
  /** Return to the view. The selection is the one from before editing. */
  onExit: () => void;
}) {
  const t = useT();
  const { store, session, onExit } = props;
  const exitHandler = useAsRef(onExit);
  // The canvases follow each stroke sample themselves. The editor and its
  // skin check update when a stroke starts and ends.
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSettledSnapshot,
    store.getSettledSnapshot,
  );
  const work = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const [tool, setTool] = useState<PaintTool>("pencil");
  const [layer, setLayer] = useState<SkinLayer>("base");
  const [color, setColor] = useState<Rgba>([76, 118, 160, 255]);
  const [recent, addRecent] = useRecentColors();
  const [visibility, setVisibility] = useState(allPartsVisible);
  const [size, setSize] = useState(defaultBrush.size);
  const [mirror, setMirror] = useState(defaultBrush.mirror);
  const [shade, setShade] = useState<ShadeMode>(defaultBrush.shade);
  const [shadeStrength, setShadeStrength] = useState<ShadeStrength>(
    defaultBrush.shadeStrength,
  );
  const [fillScope, setFillScope] = useState<FillScope>(defaultBrush.fillScope);
  const [interaction, setInteraction] = useState<EditorInteraction>("paint");
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [fitScale, setFitScale] = useState(5);
  const [showGrid, setShowGrid] = useState(true);
  const [highlight, setHighlight] = useState<SkinIssueId | null>(null);
  const [status, setStatus] = useState<Message>("");
  /** What a shortcut changed, for screen readers. The controls show it. */
  const [shortcutNote, setShortcutNote] = useState("");
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const zoomHints = useShortcutHints();
  const zoomInKeys = useAriaShortcuts("zoomIn");
  const textureFrame = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  /** The Save button of the phone bar, shown instead of `saveButton`. */
  const barSaveButton = useRef<HTMLButtonElement>(null);
  // The control that opened the editor unmounts: start keyboard users here.
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const modelId = useId();
  const exited = useRef(false);
  const draftsOff = work.drafts.kind === "off";

  const settings = useMemo<PaintSettings>(
    () => ({
      layer,
      color,
      visibility,
      size,
      mirror,
      shade,
      shadeStrength,
      fillScope,
    }),
    [layer, color, visibility, size, mirror, shade, shadeStrength, fillScope],
  );

  // A straight line continues the last stroke of the same tool and layer.
  useEffect(() => {
    store.resetLineAnchor();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Tool and layer changes invalidate the current line anchor.
  }, [store, tool, layer]);
  const scale = zoom === "fit" ? fitScale : zoom;
  // The check reads every pixel, so it runs once for each pixel or model
  // change. A stable result also keeps the texture from redrawing when only
  // other editor state changes.
  const issues = useMemo(
    () => checkSkin(store.pixels, snapshot.variant),
    // oxlint-disable-next-line react-hooks/exhaustive-deps, react/memo-dependencies -- `revision` marks pixel changes in the mutable `store.pixels`.
    [store, snapshot.revision, snapshot.variant],
  );
  const highlightedPixels = useMemo(
    () => issues.find((i) => i.id === highlight)?.pixels,
    [issues, highlight],
  );

  // The status clears after a while, or when the editor closes.
  const statusTimer = useLatestEffect();
  const showStatus = useCallback(
    (message: Message) => {
      setStatus(message);
      statusTimer.run(
        Effect.sleep("6 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              setStatus("");
            }),
          ),
        ),
      );
    },
    [statusTimer],
  );

  const exit = useCallback(() => {
    if (exited.current) return;
    exited.current = true;
    exitHandler.current();
  }, [exitHandler]);

  /** Cancel, Esc, and Back ask first when there are unsaved changes. */
  const requestExit = useCallback(() => {
    if (session.getSnapshot().dirty) setConfirm({ kind: "leave" });
    else exit();
  }, [session, exit]);

  // Drafts survive a closed tab. The browser may stop the page right after
  // these events, so the draft write starts before the handler returns.
  const runSession = useAtomSet(sessionJobAtom);
  useEffect(() => {
    const flush = () => {
      runSession(session.flushNow());
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [session, runSession]);

  // Back, links, and URL changes ask first while there are unsaved changes.
  // The Studio's own navigations that keep the work skip this blocker.
  const shouldBlock = useCallback(
    () => !exited.current && session.getSnapshot().dirty,
    [session],
  );
  // Until a draft of this work exists, closing the tab could lose it, so
  // the browser asks.
  const unsafeToClose = useCallback(() => {
    const state = session.getSnapshot();
    return state.dirty && state.drafts.kind !== "saved";
  }, [session]);
  const navigation = useBlocker({
    shouldBlockFn: shouldBlock,
    enableBeforeUnload: unsafeToClose,
    withResolver: true,
  });
  const blocked = navigation.status === "blocked";

  const onPainted = useCallback(() => {
    setStatus("");
    if (tool !== "pencil" && tool !== "fill") return;
    const used: Rgba =
      layer === "base" ? [color[0], color[1], color[2], 255] : color;
    addRecent(used);
  }, [tool, layer, color, addRecent]);

  const onPick = useCallback(
    (picked: Rgba) => {
      if (picked[3] === 0) {
        showStatus(t("studio.pixelClear"));
        return;
      }
      setColor(picked);
      // Alt picks with any tool and keeps it; the pick tool hands over to
      // the pencil.
      if (tool === "eyedropper") setTool("pencil");
      showStatus(t("studio.pickedColor", { color: toHex(picked) }));
    },
    [tool, showStatus, t],
  );

  const changeLayer = useCallback(
    (next: SkinLayer) => {
      setLayer(next);
      if (next === "base" && tool === "eraser") setTool("pencil");
    },
    [tool],
  );

  // The base layer is always opaque, so the eraser works on the outer layer.
  const changeTool = useCallback(
    (next: PaintTool) => {
      setTool(next);
      if (next === "eraser" && layer === "base") {
        setLayer("outer");
        showStatus(t("studio.eraserSwitchedOuterLayer"));
      }
    },
    [layer, showStatus, t],
  );
  const announce = (setting: MessageKey, value: string) => {
    setShortcutNote(t("editor.settingValue", { setting: t(setting), value }));
  };
  const resize = (step: number) => {
    const next = Number.clamp(size + step, {
      minimum: BRUSH_SIZES.min,
      maximum: BRUSH_SIZES.max,
    });
    setSize(next);
    announce("editor.size", t("editor.sizePx", { size: next }));
  };
  const zoomTo = useCallback((next: number) => {
    setZoom(Number.clamp(next, { minimum: MIN_ZOOM, maximum: MAX_ZOOM }));
  }, []);
  // Buttons and keys announce the new zoom. A pinch or wheel zooms in many
  // small steps, so it stays quiet.
  const announceZoom = (next: number) => {
    announce("editor.textureZoom", t("editor.zoomScale", { scale: next }));
  };
  const zoomBy = (step: number) => {
    const next = Number.clamp(scale + step, {
      minimum: MIN_ZOOM,
      maximum: MAX_ZOOM,
    });
    setZoom(next);
    announceZoom(next);
  };
  const fit = () => {
    setZoom("fit");
    announceZoom(fitScale);
  };

  const pointerAction = (next: EditorInteraction) => {
    setInteraction(next);
    announce(
      "editor.pointerAction",
      t(next === "paint" ? "editor.paint" : "editor.moveView"),
    );
  };
  useHotkeys(
    [
      ...toolCommands.flatMap((command) =>
        run(command, () => {
          // S on the active Shade tool switches between lighten and darken,
          // and G on the active Fill tool between face and everywhere.
          if (command === "shade" && tool === "shade") {
            const next = shade === "lighten" ? "darken" : "lighten";
            setShade(next);
            announce(
              "common.shade",
              t(next === "lighten" ? "editor.lighten" : "editor.darken"),
            );
          } else if (command === "fill" && tool === "fill") {
            const next = fillScope === "face" ? "everywhere" : "face";
            setFillScope(next);
            announce(
              "editor.fillArea",
              t(next === "face" ? "editor.face" : "editor.everywhere"),
            );
          } else {
            changeTool(command);
            announce("editor.tool", t(toolLabels[command]));
          }
        }),
      ),
      ...run("mirror", () => {
        // Fill everywhere and the pick tool ignore mirror and hide its toggle.
        if (!usesMirror(tool, fillScope)) return;
        setMirror(!mirror);
        announce("editor.mirror", t(mirror ? "editor.off" : "editor.on"));
      }),
      ...run(
        "smaller",
        () => {
          resize(-1);
        },
        true,
      ),
      ...run(
        "larger",
        () => {
          resize(1);
        },
        true,
      ),
      ...run("layer", () => {
        const next = layer === "base" ? "outer" : "base";
        changeLayer(next);
        announce(
          "editor.activeLayer",
          t(next === "base" ? "common.base" : "common.outer"),
        );
      }),
      ...run("paint", () => {
        pointerAction("paint");
      }),
      ...run("move", () => {
        pointerAction("move");
      }),
      ...run(
        "zoomIn",
        () => {
          zoomBy(2);
        },
        true,
      ),
      ...run(
        "zoomOut",
        () => {
          zoomBy(-2);
        },
        true,
      ),
      ...run("fit", fit),
      ...run(
        "undo",
        () => {
          store.undo();
        },
        true,
      ),
      ...run(
        "redo",
        () => {
          store.redo();
        },
        true,
      ),
      ...editorShortcuts.close.map((hotkey): UseHotkeyDefinition => ({
        hotkey,
        callback: () => {
          if (!popupOpen()) requestExit();
        },
        options: {
          requireReset: true,
          preventDefault: false,
          stopPropagation: false,
        },
      })),
    ],
    {
      enabled: confirm === null && !blocked,
      ignoreInputs: true,
      ignoreDefaultPrevented: true,
    },
  );

  useEffect((): (() => void) | undefined => {
    const frame = textureFrame.current;
    if (!frame) return undefined;
    const observer = new ResizeObserver(() => {
      const width = frame.clientWidth;
      if (width > 0)
        setFitScale(
          Number.clamp(Math.floor(width / SKIN_SIZE), {
            minimum: 3,
            maximum: 8,
          }),
        );
    });
    observer.observe(frame);
    return () => {
      observer.disconnect();
    };
  }, []);

  const downloadPng = useAtomSet(downloadPngAtom);
  const download = () => {
    downloadPng({ pixels: store.pixels, name: work.target.name, t });
  };

  const handle = (result: SaveResult, kind: "save" | "copy") => {
    if (result.kind === "saved") {
      void analytics.capture("editor_saved", { kind, kept: !!result.skin });
      exited.current = true;
      props.onSaved(result);
      return;
    }
    setConfirm(
      result.kind === "failed"
        ? { kind: "failed", message: result.message }
        : { kind: result.kind },
    );
  };
  const save = (replace = false) => {
    // Nothing changed: keep the exact selected file.
    if (!props.isNew && !work.dirty) {
      exit();
      return;
    }
    runSession(
      session.save({ replace }).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => {
            handle(result, "save");
          }),
        ),
      ),
    );
  };
  const saveCopy = () => {
    runSession(
      session.saveCopy().pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => {
            handle(result, "copy");
          }),
        ),
      ),
    );
  };
  const saveUnkept = () => {
    runSession(
      session.save({ keep: false }).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => {
            handle(result, "save");
          }),
        ),
      ),
    );
  };
  const discardAndLeave = () => {
    runSession(
      session.discard().pipe(
        Effect.flatMap(() =>
          Effect.sync(() => {
            leave();
          }),
        ),
      ),
    );
  };
  const keepDraftAndLeave = () => {
    runSession(
      session.flush().pipe(
        Effect.flatMap((kept) =>
          Effect.sync(() => {
            if (kept) {
              leave();
              return;
            }
            // The draft was not written, for example because storage is full.
            // Stay open so the work is not lost, and offer the PNG instead.
            const { drafts } = session.getSnapshot();
            setConfirm({
              kind: "draftFailed",
              message: drafts.kind === "off" ? drafts.message : "",
            });
          }),
        ),
      ),
    );
  };

  const convertArms = () => {
    const target =
      store.getSnapshot().variant === "classic" ? "slim" : "classic";
    store.convertVariant(target);
    showStatus(
      target === "slim"
        ? t("studio.convertedArmsSlim")
        : t("studio.convertedArmsClassic"),
    );
  };

  const transformPart = (action: PartAction) => {
    if (!store.transformPart(settings, action))
      showStatus(t("studio.nothingChanged"));
    else setStatus("");
  };

  // One confirmation for Cancel, Escape, Back, and links.
  const shown: Confirm | null = confirm ?? (blocked ? { kind: "leave" } : null);
  /** Finish leaving: let a held navigation go on, or close the editor. */
  const leave = () => {
    if (navigation.status === "blocked") {
      exited.current = true;
      navigation.proceed();
    } else exit();
  };

  const [saveState, saveLabel]: [SaveState, string] = work.busy
    ? ["saving", t("studio.saving")]
    : work.dirty
      ? [
          "unsaved",
          work.drafts.kind === "saved"
            ? t("studio.unsavedChangesDraftKept")
            : t("studio.unsavedChanges"),
        ]
      : work.target.skinId
        ? ["saved", t("studio.saved")]
        : draftsOff
          ? ["unavailable", t("studio.cannotKeptBrowser")]
          : ["unsaved", t("studio.notSavedYet")];

  return (
    <TooltipProvider>
      {/* On phones the sections stack in one column. This wrapper lets the
          Save bar stick to the screen bottom through both of them. */}
      <div className="flex min-w-0 flex-col gap-2 sm:contents">
        <section
          aria-label={t("studio.skinBeingEdited")}
          className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3 text-card-foreground ph-no-capture sm:p-4"
        >
          <div className="flex min-h-8 items-center gap-2">
            <h2
              ref={heading}
              tabIndex={-1}
              className="truncate text-base font-semibold outline-none"
            >
              {props.isNew
                ? work.target.name
                : t("studio.editingName", { name: work.target.name })}
            </h2>
            <SaveStatus state={saveState} label={saveLabel} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={cn("ml-auto", coarse)}
                    aria-label={t("common.downloadPng")}
                    onClick={download}
                  />
                }
              >
                <Download />
              </TooltipTrigger>
              <TooltipContent>{t("common.downloadPng")}</TooltipContent>
            </Tooltip>
          </div>
          {draftsOff && (
            <Alert>
              <AlertTitle>{t("studio.draftsOff")}</AlertTitle>
              <AlertDescription>
                {t("studio.downloadPngKeepWork")}
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <EditorToolbar
              tool={tool}
              layer={layer}
              interaction={interaction}
              canUndo={snapshot.canUndo}
              canRedo={snapshot.canRedo}
              onTool={changeTool}
              onInteraction={setInteraction}
              onUndo={() => {
                store.undo();
              }}
              onRedo={() => {
                store.redo();
              }}
            />
            <LayerToggle layer={layer} onLayerChange={changeLayer} />
            <span className="ml-auto flex items-center">
              <ShortcutHints handle={zoomHints} />
              <HintTrigger
                hints={zoomHints}
                label={t("studio.zoomTextureOut")}
                commands={["zoomOut"]}
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={coarse}
                    aria-label={t("studio.zoomTextureOut")}
                    aria-keyshortcuts={editorShortcuts.zoomOut.join(" ")}
                    disabled={scale <= MIN_ZOOM}
                    focusableWhenDisabled
                    onClick={() => {
                      zoomBy(-2);
                    }}
                  />
                }
              >
                <ZoomOut />
              </HintTrigger>
              <HintTrigger
                hints={zoomHints}
                label={t("studio.zoomTexture")}
                commands={["zoomIn"]}
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={coarse}
                    aria-label={t("studio.zoomTexture")}
                    aria-keyshortcuts={zoomInKeys}
                    disabled={scale >= MAX_ZOOM}
                    focusableWhenDisabled
                    onClick={() => {
                      zoomBy(2);
                    }}
                  />
                }
              >
                <ZoomIn />
              </HintTrigger>
              <HintTrigger
                hints={zoomHints}
                label={t("studio.fit")}
                commands={["fit"]}
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={coarse}
                    aria-label={t("studio.fit")}
                    aria-keyshortcuts={editorShortcuts.fit.join(" ")}
                    aria-pressed={zoom === "fit"}
                    onClick={fit}
                  />
                }
              >
                <Maximize />
              </HintTrigger>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Toggle
                      size="sm"
                      className={coarse}
                      aria-label={t("studio.pixelGrid")}
                      pressed={showGrid}
                      onPressedChange={setShowGrid}
                    />
                  }
                >
                  <Grid3x3 />
                </TooltipTrigger>
                <TooltipContent>
                  {/* Below this scale the texture draws no grid lines. */}
                  {showGrid && scale < GRID_MIN_SCALE
                    ? t("studio.pixelGridZoomIn")
                    : t("studio.pixelGrid")}
                </TooltipContent>
              </Tooltip>
            </span>
          </div>
          <ToolOptions
            tool={tool}
            size={size}
            mirror={mirror}
            shade={shade}
            shadeStrength={shadeStrength}
            fillScope={fillScope}
            onSize={setSize}
            onMirror={setMirror}
            onShade={setShade}
            onShadeStrength={setShadeStrength}
            onFillScope={setFillScope}
          />
          <output
            className={status ? "text-xs text-muted-foreground" : "sr-only"}
            aria-live="polite"
          >
            {t.message(status)}
          </output>
          <p className="sr-only" aria-live="polite">
            {shortcutNote}
          </p>
          <div
            ref={textureFrame}
            className={cn(
              "max-h-[70dvh] overflow-auto",
              zoom === "fit" && "flex justify-center",
            )}
          >
            <TextureCanvas
              store={store}
              tool={tool}
              settings={settings}
              interaction={interaction}
              scale={scale}
              showGrid={showGrid}
              highlight={highlightedPixels}
              onZoom={zoomTo}
              onPick={onPick}
              onPainted={onPainted}
              onStatus={showStatus}
            />
          </div>
          <ColorControls
            color={color}
            layer={layer}
            recent={recent}
            onChange={setColor}
          />
        </section>

        <section
          aria-label={t("studio.livePreview")}
          className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3 text-card-foreground ph-no-capture sm:p-4"
        >
          <ModelCanvas
            store={store}
            tool={tool}
            settings={settings}
            interaction={interaction}
            onPick={onPick}
            onPainted={onPainted}
            onStatus={showStatus}
            frameClassName="min-h-56"
          />
          <Button
            ref={saveButton}
            className="max-sm:hidden"
            disabled={work.busy}
            onClick={() => {
              save();
            }}
          >
            {props.isNew ? t("common.saveLibrary") : t("studio.saveChanges")}
          </Button>
          <div className="flex flex-wrap gap-2">
            {!props.isNew && (
              <Button
                variant="outline"
                className="flex-1"
                disabled={work.busy}
                onClick={() => {
                  saveCopy();
                }}
              >
                {t("common.saveCopy")}
              </Button>
            )}
            <Button
              variant="ghost"
              className="flex-1"
              disabled={work.busy}
              onClick={requestExit}
            >
              {t("common.cancel")}
            </Button>
          </div>
          <SkinIssueAlerts
            issues={issues}
            highlighted={highlight}
            onHighlight={setHighlight}
            onAllFixed={() => {
              const visible = saveButton.current?.offsetParent
                ? saveButton.current
                : barSaveButton.current;
              visible?.focus();
            }}
            onRepair={(id) => {
              store.apply((pixels, builder) => {
                repairSkin(id, pixels, store.getSnapshot().variant, builder);
              });
              setHighlight(null);
              void analytics.capture("editor_check_fix_applied", { issue: id });
            }}
            onVariant={(variant) => {
              store.setVariant(variant);
            }}
          />
          <div className="flex flex-col gap-1.5">
            <span id={modelId} className="text-sm font-medium">
              {t("common.model")}
            </span>
            <ModelSelector
              aria-labelledby={modelId}
              layout="stacked"
              value={snapshot.variant}
              onValueChange={(variant) => {
                store.setVariant(variant);
              }}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-auto min-h-8 max-w-full self-start text-left whitespace-normal"
                    onClick={convertArms}
                  />
                }
              >
                {snapshot.variant === "classic"
                  ? t("studio.convertArmsSlim")
                  : t("studio.convertArmsClassic")}
              </TooltipTrigger>
              <TooltipContent>
                {t("studio.changesArmPixelsModelUndoRestoresThem")}
              </TooltipContent>
            </Tooltip>
          </div>
          <PartActions
            layer={layer}
            visibility={visibility}
            onAction={transformPart}
          />
          <VisibleParts
            visibility={visibility}
            onVisibilityChange={setVisibility}
          />
        </section>

        {/* On phones the toolbar and Save are a screen apart, so Undo, Redo,
          and Save stay at the bottom of the screen. */}
        <div className="sticky bottom-2 z-10 flex items-center gap-1 rounded-xl border bg-card p-2 text-card-foreground shadow-md sm:hidden">
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label={t("common.undo")}
            disabled={!snapshot.canUndo}
            focusableWhenDisabled
            onClick={() => {
              store.undo();
            }}
          >
            <Undo2 />
          </Button>
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label={t("common.redo")}
            disabled={!snapshot.canRedo}
            focusableWhenDisabled
            onClick={() => {
              store.redo();
            }}
          >
            <Redo2 />
          </Button>
          <Button
            ref={barSaveButton}
            size="lg"
            className="ml-auto"
            disabled={work.busy}
            onClick={() => {
              save();
            }}
          >
            {props.isNew ? t("common.saveLibrary") : t("studio.saveChanges")}
          </Button>
        </div>
      </div>

      <AlertDialog
        open={shown !== null}
        onOpenChange={(open) => {
          if (open) return;
          setConfirm(null);
          navigation.reset?.();
        }}
      >
        <AlertDialogContent>
          {shown && (
            <ConfirmBody
              confirm={shown}
              draftsOff={draftsOff}
              onCopy={() => {
                setConfirm(null);
                saveCopy();
              }}
              onReplace={() => {
                setConfirm(null);
                save(true);
              }}
              onUnkept={() => {
                setConfirm(null);
                saveUnkept();
              }}
              onDiscard={() => {
                setConfirm(null);
                discardAndLeave();
              }}
              onKeepDraft={() => {
                setConfirm(null);
                keepDraftAndLeave();
              }}
              onDownload={() => {
                setConfirm(null);
                download();
              }}
            />
          )}
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
}

function ConfirmBody(props: {
  confirm: Confirm;
  draftsOff: boolean;
  onCopy: () => void;
  onReplace: () => void;
  onUnkept: () => void;
  onDiscard: () => void;
  onKeepDraft: () => void;
  onDownload: () => void;
}) {
  const t = useT();
  const { confirm } = props;
  const reason =
    confirm.kind === "failed" || confirm.kind === "draftFailed"
      ? t.message(confirm.message)
      : "";
  const text = {
    changed: [
      t("studio.skinChangedAnotherTab"),
      t("studio.saveYoursCopyReplaceOtherVersion"),
    ],
    removed: [t("studio.skinWasRemoved"), t("studio.saveWorkCopyKeep")],
    failed: [
      t("studio.skinCouldNotSaved"),
      `${reason} ${t("studio.youCanStillUseWithoutSaving")}`,
    ],
    draftFailed: [
      t("studio.draftNotKept"),
      `${reason} ${t("studio.downloadPngKeepWork")}`.trim(),
    ],
    leave: [
      t("studio.closeEditor"),
      props.draftsOff
        ? t("studio.draftsOffSoClosingLosesChanges")
        : t("studio.keepChangesDraftDiscardThem"),
    ],
  }[confirm.kind];
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{text[0]}</AlertDialogTitle>
        <AlertDialogDescription>{text[1]}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>
          {confirm.kind === "leave" || confirm.kind === "draftFailed"
            ? t("studio.keepEditing")
            : t("common.cancel")}
        </AlertDialogCancel>
        {confirm.kind === "changed" && (
          <Button variant="outline" onClick={props.onReplace}>
            {t("studio.replace")}
          </Button>
        )}
        {(confirm.kind === "changed" || confirm.kind === "removed") && (
          <Button onClick={props.onCopy}>{t("common.saveCopy")}</Button>
        )}
        {confirm.kind === "failed" && (
          <Button onClick={props.onUnkept}>
            {t("studio.useWithoutSaving")}
          </Button>
        )}
        {confirm.kind === "leave" && (
          <Button variant="destructive" onClick={props.onDiscard}>
            {t("studio.discardChanges")}
          </Button>
        )}
        {confirm.kind === "draftFailed" && (
          <Button onClick={props.onDownload}>
            <Download data-icon="inline-start" />
            {t("common.downloadPng")}
          </Button>
        )}
        {confirm.kind === "leave" && !props.draftsOff && (
          <Button onClick={props.onKeepDraft}>
            {t("studio.keepDraftClose")}
          </Button>
        )}
      </AlertDialogFooter>
    </>
  );
}
