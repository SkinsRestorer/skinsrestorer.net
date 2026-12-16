"use client";

import type { MessageKey, Translator } from "@/lib/messages";

import { Link } from "@tanstack/react-router";
import { useAtomSet } from "@effect/atom-react";
import { Cause, DateTime, Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import {
  FileArchive,
  Images,
  Link2,
  PanelLeft,
  Pencil,
  Upload,
  X,
} from "lucide-react";
import { analytics } from "@/lib/analytics";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAsRef } from "@/hooks/use-as-ref";
import {
  documentOf,
  EditorSession,
  type SaveResult,
} from "@/lib/editor-session";
import { appRuntime } from "@/lib/atom-runtime";
import {
  downloadSkinEffect,
  useSkinLibrary,
} from "@/lib/hooks/use-skin-library";
import { useSkinSelection } from "@/lib/hooks/use-skin-selection";
import {
  createTemplate,
  exportSkinPng,
  MAX_SKIN_FILE_BYTES,
} from "@/lib/skin-document";
import {
  browserStorage,
  discardDraft,
  readDraft,
  type KeyValueStorage,
} from "@/lib/skin-draft";
import { SkinEditorStore } from "@/lib/skin-editor-store";
import { browserLibrary, withLibrary } from "@/lib/skin-library-client";
import { useLatestEffect } from "@/lib/hooks/use-latest-effect";
import { abortable, rejectionCause } from "@/lib/latest-effect";
import { prepareSkinContent, type StoredSkin } from "@/lib/skin-library";
import { galleryPermalink, type GallerySkin } from "@/lib/skin-gallery";
import {
  readSkinFileTexture,
  withGallerySkin,
  withoutSkinReference,
  type StudioEntry,
  type StudioSearch,
} from "@/lib/studio";
import { useLocale, useT } from "@/lib/i18n-react";
import { cn, findOption } from "@/lib/utils";
import { DraftRecovery } from "./draft-recovery";
import { StudioChunkBoundary } from "./studio-chunk-boundary";
import { loadSkinView } from "./load-skin-view";
import { SelectedSkinView } from "./selected-skin-view";
import { StudioCommandOptions } from "./studio-command-options";
import { StudioGallery } from "./studio-gallery";
import {
  AddSkinMenu,
  StudioLibrary,
  type LibraryCommands,
} from "./studio-library";
import { useEditorHistoryEntry } from "./use-editor-history-entry";
import { useStudioCommandForm } from "./use-studio-command-form";
import { useStudioSearch } from "./use-studio-search";
import { TextureDialog } from "./texture-dialog";
import { useStudioUrlImports } from "./use-studio-url-imports";

// The editor brings in three.js. Load it after hydration so the upload
// form works sooner.
const loadEditor = () => import("./studio-editor");
const StudioEditor = lazy(loadEditor);

/**
 * Fetch the 3D view and editor once the page is idle, so it is ready when someone
 * picks a skin without competing with the first render. A failed prefetch
 * is retried when the view renders.
 */
function usePrefetchStudio() {
  const load = useLatestEffect();
  useEffect(() => {
    const prefetch = Effect.all(
      [
        abortable(loadSkinView).pipe(
          Effect.catch(() => Effect.logDebug("Skin preview preload failed")),
        ),
        abortable(loadEditor).pipe(
          Effect.catch(() => Effect.logDebug("Editor preload failed")),
        ),
      ],
      { concurrency: 2, discard: true },
    );
    if (typeof globalThis.requestIdleCallback === "function") {
      const id = globalThis.requestIdleCallback(
        () => {
          load.run(prefetch);
        },
        { timeout: 10_000 },
      );
      return () => {
        globalThis.cancelIdleCallback(id);
        load.cancel();
      };
    }
    load.run(Effect.sleep("2 seconds").pipe(Effect.andThen(prefetch)));
    return () => {
      load.cancel();
    };
  }, [load]);
}

const intro: Record<
  StudioEntry,
  { title: MessageKey; description: MessageKey; guide: string }
> = {
  studio: {
    title: "studio.title",
    description: "studio.description",
    guide: "features/skin-editor",
  },
  upload: {
    title: "upload.title",
    description: "upload.description",
    guide: "features/skin-upload",
  },
  generator: {
    title: "generator.title",
    description: "generator.description",
    guide: "configuration/custom-skins",
  },
};

const panel =
  "min-w-0 rounded-xl border bg-card p-3 text-card-foreground sm:p-4";

/** SkinsRestorer storage files. The picker lists only these where it can. */
const SKIN_FILE_ACCEPT = ".playerskin,.urlskin,.customskin,.legacyskin,.skin";

/**
 * iOS and iPadOS map `accept` to system file types. These extensions have
 * none, so Safari greys out every file. There the picker lists all files,
 * and opening checks the content instead.
 */
function skinFileAccept() {
  const { userAgent, maxTouchPoints } = navigator;
  const appleTouch =
    /iPad|iPhone|iPod/u.test(userAgent) ||
    (userAgent.includes("Macintosh") && maxTouchPoints > 1);
  return appleTouch ? "" : SKIN_FILE_ACCEPT;
}

/** Ends an editor session. The last draft write finishes on its own. */
const disposeSessionAtom = Atom.keepAlive(
  appRuntime.fn((session: EditorSession) => session.dispose(), {
    concurrent: true,
  }),
);

/** One pixel store and library session for the whole Studio visit. */
function useEditorSession() {
  const t = useT();
  // Read on each copy, so copies follow a language switch.
  const locale = useAsRef(useLocale());
  // oxlint-disable-next-line react/hook-use-state -- This value uses lazy initialization and has no setter.
  const [editor] = useState(() => {
    const store = new SkinEditorStore();
    // The server renders without a library; the browser opens it.
    const session = new EditorSession(store, browserLibrary(), {
      locale: () => locale.current,
    });
    session.start(createTemplate("classic"), { name: t("common.newSkin") });
    return { store, session };
  });
  // Disposing writes the last draft, which finishes after the Studio closes.
  const dispose = useAtomSet(disposeSessionAtom);
  useEffect(
    () => () => {
      dispose(editor.session);
    },
    [editor, dispose],
  );
  return editor;
}

/**
 * The editor in the center and options columns. Its props are stable, so
 * Studio renders for the library, the selection, or the URL do not render
 * the editor while the user paints.
 */
const StudioEditorPane = memo(function StudioEditorPane(props: {
  store: SkinEditorStore;
  session: EditorSession;
  isNew: boolean;
  onSaved: (result: Extract<SaveResult, { kind: "saved" }>) => void;
  onExit: () => void;
}) {
  return (
    <StudioChunkBoundary onExit={props.onExit}>
      <Suspense fallback={<Skeleton className="h-[480px]" />}>
        <StudioEditor
          store={props.store}
          session={props.session}
          isNew={props.isNew}
          onSaved={props.onSaved}
          onExit={props.onExit}
        />
      </Suspense>
    </StudioChunkBoundary>
  );
});

/**
 * The Studio: the library on the left, the selected skin in 3D in the
 * center, and the options for its command on the right. Upload and
 * Generator render it with a fixed purpose. Gallery and texture imports read
 * public images; the selected skin uploads only through the generate button.
 *
 * Public choices live in the URL: the gallery skin, a texture link, the
 * list shown, and the gallery search. Library skins and the API key never
 * do. The editor has its own history entry, so Back returns to the view.
 */
export function SkinStudio(props: {
  entry: StudioEntry;
  search: StudioSearch;
}) {
  const t = useT();
  const locale = useLocale();
  const { search } = props;
  const selection = useSkinSelection();
  const { store, state } = selection;
  const library = useSkinLibrary();
  const editor = useEditorSession();
  usePrefetchStudio();
  const [drawer, setDrawer] = useState(false);
  const [textureDialog, setTextureDialog] = useState(false);
  const [dragging, setDragging] = useState(false);
  const pngInput = useRef<HTMLInputElement>(null);
  const skinFileInput = useRef<HTMLInputElement>(null);
  const current = state.selection;

  const url = useStudioSearch(search);
  const { source, updateSearch, dropSkinReference } = url;
  const focusAfter = useRef<"selection" | "edit" | null>(null);
  const imports = useStudioUrlImports({
    search,
    source,
    store,
    client: library.client,
    onGalleryOpened: () => {
      if (!current) focusAfter.current = "selection";
      setDrawer(false);
    },
  });
  const { gallery, cancelImport, importTexture } = imports;

  /** Where focus goes once the next view has rendered. */
  const focusIds = useId();
  const selectionHeadingId = `${focusIds}-selection`;
  const editButtonId = `${focusIds}-edit`;
  const keepButtonId = `${focusIds}-keep`;

  const editorEntry = useEditorHistoryEntry(() => {
    // The editor unmounts with its focused control: return to Edit skin.
    focusAfter.current = "edit";
    // A new session id, so kept drafts show as recoverable work.
    editor.session.start(createTemplate("classic"), {
      name: t("common.newSkin"),
    });
  });
  const { mode } = editorEntry;
  const openEditor = (isNew: boolean) => {
    setDrawer(false);
    editorEntry.openEditor(isNew);
  };

  useEffect(() => {
    const id =
      focusAfter.current === "edit"
        ? editButtonId
        : focusAfter.current === "selection"
          ? selectionHeadingId
          : undefined;
    // useId() values contain characters that CSS selectors must escape.
    const element = id ? document.querySelector(`#${CSS.escape(id)}`) : null;
    const target = element instanceof HTMLElement ? element : null;
    if (mode.kind === "edit") return;
    // Without an Edit skin button there is nothing to return to.
    if (!target && focusAfter.current === "edit") focusAfter.current = null;
    if (!target) return;
    focusAfter.current = null;
    target.focus();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new selection renders the element that takes focus.
  }, [mode.kind, current?.token, editButtonId, selectionHeadingId]);

  // A phone drawer has no place on wider screens.
  useEffect(() => {
    const wide = globalThis.matchMedia("(min-width: 1024px)");
    const close = () => {
      if (wide.matches) setDrawer(false);
    };
    wide.addEventListener("change", close);
    return () => {
      wide.removeEventListener("change", close);
    };
  }, []);

  // ---- Choices in the page ----

  // A newer file replaces one that is still being read.
  const skinFileRead = useLatestEffect();
  const textureOpened = () => {
    focusAfter.current = "selection";
    setDrawer(false);
  };
  const openSkinFile = (file: File) => {
    skinFileRead.run(
      abortable(() => file.text()).pipe(
        Effect.flatMap((text) => Effect.fromResult(readSkinFileTexture(text))),
        Effect.match({
          onSuccess: ({ url: texture, legacy }) => {
            dropSkinReference();
            // Warn about the old format only once its skin actually opened.
            importTexture(texture, false, () => {
              textureOpened();
              if (legacy)
                toast.warning(t("studio.fallingBackLegacySkinFormat"), {
                  description: t(
                    "studio.pleaseUpdateSkinsrestorerSoonPossible",
                  ),
                });
            });
          },
          onFailure: (error) => {
            toast.error(t("studio.skinFileCouldNotOpen"), {
              description: `${t.error(rejectionCause(error))} ${t("studio.skinFileHint")}`,
            });
          },
        }),
      ),
    );
  };

  const commands: LibraryCommands = {
    upload: () => pngInput.current?.click(),
    create: () => {
      // A newer choice owns the workspace: drop pending imports and decodes.
      cancelImport();
      editor.session.start(createTemplate(state.variant), {
        name: t("common.newSkin"),
      });
      openEditor(true);
      void analytics.capture("editor_opened", { source: "template" });
    },
    openSkinFile: () => {
      const input = skinFileInput.current;
      if (!input) return;
      input.accept = skinFileAccept();
      input.click();
    },
    openTexture: () => {
      setTextureDialog(true);
    },
  };

  const choose = (skin: StoredSkin) => {
    cancelImport();
    if (!current || drawer) focusAfter.current = "selection";
    store.selectSkin(skin);
    dropSkinReference();
    setDrawer(false);
    void analytics.capture("skin_library_action_completed", {
      action: "select",
    });
  };

  const selectFiles = (files: readonly File[]) => {
    const pngs = files.filter(
      (file) => file.type === "image/png" || /\.png$/iu.test(file.name),
    );
    const rejected = files.length - pngs.length;
    const fitting = pngs.filter((file) => file.size <= MAX_SKIN_FILE_BYTES);
    if (rejected || fitting.length < pngs.length)
      toast.error(t("studio.choosePngFilesUp5Mb"));
    if (fitting.length > 0) {
      cancelImport();
      setDrawer(false);
      // The button that opened the file picker can unmount with the empty
      // view, so move focus to the new selection.
      focusAfter.current = "selection";
      store.selectFiles(fitting.slice(0, 20));
      dropSkinReference();
    }
  };

  const openGallery = () => {
    if (source !== "gallery") url.changeSource("gallery");
    if (current && globalThis.matchMedia("(max-width: 1023px)").matches)
      setDrawer(true);
  };
  /** A click adds a history entry, so Back returns to the earlier skin. */
  const chooseGallery = (skin: GallerySkin) => {
    url.cancelQueryWrite();
    const update = (prev: StudioSearch) =>
      withGallerySkin({ ...prev, q: url.query }, skin.id);
    if (search.skin === skin.id) {
      void updateSearch(update);
      imports.importGallery(skin);
    } else void updateSearch(update, "push");
  };

  const keepGallery = () => {
    if (current?.origin !== "gallery" || current.status !== "ready") return;
    const client = library.client;
    if (!client) return;
    const token = current.token;
    const variant = state.variant;
    cancelImport();
    imports.task.run(
      client
        .run(
          Effect.gen(function* () {
            const content = yield* prepareSkinContent(current.file, variant);
            return yield* withLibrary((l) =>
              l.add(
                { name: current.name, content, source: { kind: "file" } },
                { dedupe: true },
              ),
            );
          }),
        )
        .pipe(
          Effect.match({
            onSuccess: ({ skin }) => {
              const latest = store.getSnapshot();
              if (
                latest.selection?.token !== token ||
                latest.variant !== variant
              )
                return;
              // The save button unmounts with the gallery skin. Move focus to
              // the kept skin unless the user has moved it elsewhere.
              const active = document.activeElement;
              if (
                !active ||
                active === document.body ||
                active.id === keepButtonId
              )
                focusAfter.current = "selection";
              store.selectSkin(skin);
              dropSkinReference();
            },
            onFailure: (error) => {
              toast.error(t.error(error));
            },
          }),
        ),
    );
  };
  const editSelected = () => {
    if (current?.status !== "ready") return;
    const { token } = current;
    cancelImport();
    imports.task.run(
      documentOf(current.file, state.variant).pipe(
        Effect.match({
          onSuccess: (document) => {
            // Another skin was selected while this one was decoding.
            if (store.getSnapshot().selection?.token !== token) return;
            editor.session.start(document, {
              skinId: current.skinId,
              baseRevision: current.revision,
              name: current.name,
            });
            openEditor(current.origin === "gallery");
            void analytics.capture("skin_edit_opened", { page: props.entry });
          },
          onFailure: (error) => {
            toast.error(t.error(error.cause));
          },
        }),
      ),
    );
  };

  const saved = (result: Extract<SaveResult, { kind: "saved" }>) => {
    if (result.skin) store.selectSkin(result.skin, "editor");
    else
      store.select(result.file, {
        origin: "editor",
        variant: result.variant,
        name: result.name,
      });
    // The view's entry still names the gallery skin; replace it once Back
    // has reached it, so the saved skin stays selected.
    editorEntry.exitEdit(() => {
      void updateSearch((prev) => ({
        ...withoutSkinReference(prev),
        source: "library",
      }));
    });
  };
  // Stable callbacks keep the memoized editor pane from rendering again.
  const savedRef = useAsRef(saved);
  const exitRef = useAsRef(editorEntry.exitEdit);
  const onEditorSaved = useCallback(
    (result: Extract<SaveResult, { kind: "saved" }>) => {
      savedRef.current(result);
    },
    [savedRef],
  );
  const onEditorExit = useCallback(() => {
    exitRef.current();
  }, [exitRef]);

  const command = useStudioCommandForm({
    entry: props.entry,
    intent: search.intent,
    file: selection.file,
    variant: state.variant,
    current,
    pendingGallery: imports.pendingGallery,
  });

  const editing = mode.kind === "edit";
  const browsing = !editing && !current && source === "gallery";
  const info = intro[props.entry];

  const libraryView = (layout: "rail" | "drawer", close?: React.ReactNode) => (
    <Tabs
      className="group/tabs"
      orientation="horizontal"
      value={source}
      onValueChange={(value: unknown) => {
        const next = findOption(["library", "gallery"], value);
        if (next) url.changeSource(next);
      }}
    >
      {close && <div className="flex justify-end">{close}</div>}
      <TabsList className="w-full" aria-label={t("common.skinSources")}>
        <TabsTrigger
          className="relative h-auto w-full min-w-0 whitespace-normal"
          value="library"
        >
          {t("common.library")}
        </TabsTrigger>
        <TabsTrigger
          className="relative h-auto w-full min-w-0 whitespace-normal"
          value="gallery"
        >
          {t("common.gallery")}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="library">
        <StudioLibrary
          library={library}
          selectedId={current?.skinId}
          commands={commands}
          onSelect={choose}
          onReverted={(skin) => {
            if (skin.id === current?.skinId) store.selectSkin(skin);
          }}
          layout={layout}
        />
      </TabsContent>
      <TabsContent value="gallery">
        <StudioGallery
          state={gallery.state}
          query={url.query}
          onQuery={url.changeQuery}
          onRetry={gallery.retry}
          onSelect={chooseGallery}
          selectedId={current?.galleryId}
          pendingId={imports.pendingGallery}
          layout={browsing && layout === "rail" ? "expanded" : layout}
        />
      </TabsContent>
    </Tabs>
  );

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-4 pt-5 pb-10 lg:px-6 lg:pt-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-3xl font-bold tracking-tight">{t(info.title)}</h1>
        <p className="text-sm text-muted-foreground">
          {t(info.description)}{" "}
          <Link
            to="/{-$lang}/docs/$"
            params={{
              lang: locale === "en" ? undefined : locale,
              _splat: info.guide,
            }}
            className="text-foreground underline underline-offset-4"
          >
            {t("studio.readGuide")}
          </Link>
        </p>
      </header>

      <div
        className={cn(
          "grid grid-cols-1 items-start gap-4",
          editing
            ? "sm:grid-cols-[minmax(0,1fr)_16rem] lg:grid-cols-[minmax(0,1fr)_21rem]"
            : current
              ? "lg:grid-cols-[14rem_minmax(0,1fr)_19rem] xl:grid-cols-[16rem_minmax(0,1fr)_21rem]"
              : !browsing && "lg:grid-cols-[16rem_minmax(0,1fr)]",
        )}
      >
        {!editing && current && (
          <div className="flex items-center gap-2 lg:hidden">
            <Button
              variant="outline"
              aria-expanded={drawer}
              onClick={() => {
                setDrawer(true);
              }}
            >
              <PanelLeft data-icon="inline-start" />
              {t(source === "gallery" ? "common.gallery" : "common.library")}
            </Button>
            <span className="ml-auto">
              <AddSkinMenu commands={commands} />
            </span>
          </div>
        )}

        {!editing && (
          <aside
            aria-label={t("common.skinSources")}
            className={cn(
              panel,
              current && "hidden lg:block",
              browsing
                ? "order-last"
                : "max-lg:order-last lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto",
            )}
          >
            {libraryView("rail")}
          </aside>
        )}

        {mode.kind === "edit" ? (
          <StudioEditorPane
            store={editor.store}
            session={editor.session}
            isNew={mode.isNew}
            onSaved={onEditorSaved}
            onExit={onEditorExit}
          />
        ) : (
          <>
            {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Dropping a file is a pointer shortcut; the file picker in this panel is the keyboard path. */}
            <section
              aria-label={t("common.skin")}
              className={cn(
                panel,
                "flex flex-col gap-3",
                dragging && "ring-2 ring-foreground/40",
              )}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes("Files")) return;
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(event) => {
                const next = event.relatedTarget;
                if (!(
                  next instanceof Node && event.currentTarget.contains(next)
                ))
                  setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                selectFiles([...event.dataTransfer.files]);
              }}
            >
              <LegacyDraftAlerts migrated={library.migrated?.status} />
              {(imports.galleryError !== undefined ||
                (imports.wantedGallery &&
                  gallery.state.status === "error")) && (
                <Alert variant="destructive">
                  <AlertDescription>
                    {t(
                      imports.galleryError ??
                        "gallery.galleryCouldNotLoadedTryAgain",
                    )}
                  </AlertDescription>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (gallery.state.status === "error") gallery.retry();
                      else {
                        openGallery();
                        imports.clearGalleryError();
                      }
                    }}
                  >
                    {t(
                      gallery.state.status === "error"
                        ? "common.tryAgain"
                        : "common.browseGallery",
                    )}
                  </Button>
                </Alert>
              )}
              <DraftRecovery
                session={editor.session}
                library={library.client}
                libraryState={library.state}
                onContinue={() => {
                  openEditor(!editor.session.getSnapshot().target.skinId);
                }}
                onSavedSkin={(skin) => {
                  cancelImport();
                  store.selectSkin(skin);
                  dropSkinReference();
                }}
              />
              {current ? (
                <SelectedSkinView
                  selection={current}
                  variant={state.variant}
                  previewUrl={state.previewUrl}
                  capeUrl={command.capeUrl}
                  onEdit={editSelected}
                  onUseLatest={() => {
                    // The link unmounts with the notice: focus the new version.
                    focusAfter.current = "selection";
                    // oxlint-disable-next-line react/hooks -- `useLatest` is a store method, not a React hook.
                    store.useLatest();
                  }}
                  headingId={selectionHeadingId}
                  editButtonId={editButtonId}
                  keepButtonId={keepButtonId}
                  onKeep={
                    // Without storage, the button could only fail.
                    current.origin === "gallery" &&
                    library.client &&
                    library.state.status !== "unavailable"
                      ? keepGallery
                      : undefined
                  }
                  storageBlocked={
                    !library.client || library.state.status === "unavailable"
                  }
                  galleryLink={
                    current.galleryId
                      ? galleryPermalink(
                          current.galleryId,
                          locale,
                          command.fixed,
                        )
                      : undefined
                  }
                />
              ) : (
                <div
                  className={cn(
                    "flex items-center justify-center gap-4",
                    !browsing &&
                      "studio-start min-h-96 flex-col gap-0 rounded-xl border border-dashed sm:flex-row sm:gap-4",
                  )}
                >
                  {!browsing && (
                    <img
                      src="/skinsrestorer-character.png"
                      alt=""
                      width={640}
                      height={760}
                      className="h-36 w-auto object-contain sm:h-72"
                    />
                  )}
                  {!browsing && (
                    <Empty className="max-w-lg">
                      <EmptyHeader>
                        <EmptyTitle>
                          <h2 className="text-2xl font-semibold tracking-tight">
                            {t("studio.noSkinSelected")}
                          </h2>
                        </EmptyTitle>
                        <EmptyDescription>
                          {t("studio.dropPng")}
                        </EmptyDescription>
                      </EmptyHeader>
                      <div className="flex flex-wrap justify-center gap-2">
                        {/* The native file picker changes nothing on the page. */}
                        <Button onClick={commands.upload} data-no-dead-click>
                          <Upload data-icon="inline-start" />
                          {t("studio.uploadSkin")}
                        </Button>
                        <Button variant="outline" onClick={commands.create}>
                          <Pencil data-icon="inline-start" />
                          {t("common.createSkin")}
                        </Button>
                        <Button variant="outline" onClick={openGallery}>
                          <Images data-icon="inline-start" />
                          {t("common.browseGallery")}
                        </Button>
                        <Button variant="ghost" onClick={commands.openTexture}>
                          <Link2 data-icon="inline-start" />
                          {t("common.openTextureUrl")}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={commands.openSkinFile}
                          data-no-dead-click
                        >
                          <FileArchive data-icon="inline-start" />
                          {t("library.openSkinFile")}
                        </Button>
                      </div>
                    </Empty>
                  )}
                  {browsing && (
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      <Button onClick={commands.upload} data-no-dead-click>
                        <Upload data-icon="inline-start" />
                        {t("studio.uploadSkin")}
                      </Button>
                      <Button variant="outline" onClick={commands.create}>
                        <Pencil data-icon="inline-start" />
                        {t("common.createSkin")}
                      </Button>
                      <AddSkinMenu commands={commands} />
                    </div>
                  )}
                </div>
              )}
            </section>

            {current && (
              <section
                aria-label={t("studio.options")}
                className={cn(panel, "flex flex-col gap-4")}
              >
                <StudioCommandOptions
                  command={command}
                  current={current}
                  variant={state.variant}
                  onVariant={(value) => {
                    store.setVariant(value);
                  }}
                />
              </section>
            )}
          </>
        )}
      </div>

      <input
        ref={pngInput}
        type="file"
        accept=".png,image/png"
        multiple
        hidden
        aria-label={t("studio.selectSkinPngFiles")}
        onChange={(event) => {
          selectFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      <input
        ref={skinFileInput}
        type="file"
        accept={SKIN_FILE_ACCEPT}
        hidden
        aria-label={t("studio.selectSkinFileReverse")}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file && file.size <= MAX_SKIN_FILE_BYTES) openSkinFile(file);
          else if (file) toast.error(t("studio.chooseFileUp5Mb"));
        }}
      />

      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-[min(16rem,82vw)] overflow-y-auto"
        >
          <SheetTitle className="sr-only">{t("common.skinSources")}</SheetTitle>
          <div className="p-3">
            {libraryView(
              "drawer",
              <SheetClose
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("studio.closeSkinBrowser")}
                  />
                }
              >
                <X />
              </SheetClose>,
            )}
          </div>
        </SheetContent>
      </Sheet>

      <TextureDialog
        open={textureDialog}
        onOpenChange={setTextureDialog}
        onOpen={(reference) => {
          setTextureDialog(false);
          dropSkinReference();
          importTexture(reference, false, textureOpened);
        }}
      />
    </div>
  );
}

/**
 * Download the old editor draft as a PNG file. A draft that cannot be read
 * or encoded shows a toast. The download finishes even when the alert closes.
 */
const downloadLegacyDraftAtom = Atom.keepAlive(
  appRuntime.fn(
    ({
      storage,
      t,
      locale,
    }: {
      readonly storage: KeyValueStorage | undefined;
      readonly t: Translator;
      readonly locale: string;
    }) =>
      readDraft(storage).pipe(
        Effect.flatMap((draft) => {
          const updated =
            draft.status === "found"
              ? DateTime.make(draft.updatedAt)
              : Option.none();
          if (draft.status !== "found" || Option.isNone(updated)) {
            return Effect.sync(() =>
              toast.error(t("studio.oldDraftCouldNotRead")),
            ).pipe(Effect.asVoid);
          }
          const date = DateTime.formatLocal(updated.value, {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            locale,
          });
          return exportSkinPng(draft.document.pixels).pipe(
            Effect.flatMap((png) =>
              downloadSkinEffect(
                new Blob([png], { type: "image/png" }),
                t("library.recoveredDraftName", { date }),
              ),
            ),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            toast.error(
              t("studio.pngCouldNotMadeError", {
                error: t.error(Cause.squash(cause)),
              }),
            );
          }),
        ),
      ),
  ),
);

function LegacyDraftAlerts(props: { migrated?: string | undefined }) {
  const t = useT();
  const locale = useLocale();
  const [hidden, setHidden] = useState(false);
  const downloadDraft = useAtomSet(downloadLegacyDraftAtom);
  const downloadLegacyDraft = () => {
    downloadDraft({ storage: browserStorage(), t, locale });
  };
  if (props.migrated === "unmoved")
    return (
      <Alert>
        <AlertTitle>{t("studio.oldDraftCouldNotMove")}</AlertTitle>
        <AlertDescription>
          {t("studio.oldDraftDownloadKeep")}
          <Button
            size="sm"
            variant="outline"
            className="mt-1"
            onClick={downloadLegacyDraft}
          >
            {t("studio.downloadDraft")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  if (props.migrated === "newer")
    return (
      <Alert>
        <AlertTitle>{t("studio.newerDraftWaiting")}</AlertTitle>
        <AlertDescription>{t("studio.reloadPageOpen")}</AlertDescription>
      </Alert>
    );
  if (props.migrated !== "corrupt" || hidden) return null;
  return (
    <Alert variant="destructive">
      <AlertTitle>{t("studio.oldDraftCouldNotRead")}</AlertTitle>
      <AlertDescription>
        <Button
          size="sm"
          variant="outline"
          className="mt-1"
          onClick={() => {
            discardDraft(browserStorage());
            setHidden(true);
          }}
        >
          {t("studio.discardDraft")}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
