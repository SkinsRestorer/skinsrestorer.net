import { useMatch } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search";
import { useDocsSearch } from "@/lib/docs-search-client";
import {
  findTreePages,
  readDocsTree,
  type SerializedDocsTree,
} from "@/lib/docs-tree";
import type { Locale } from "@/lib/i18n";
import { useLocale, useT } from "@/lib/i18n-react";
import { abortable, type PromiseRejection } from "@/lib/latest-effect";

// Shown before the reader types: the pages most readers come for.
const suggestedPaths = [
  "/docs/installation",
  "/docs/troubleshooting",
  "/docs/reference/commands-permissions",
];

type TreeResult = AsyncResult.AsyncResult<SerializedDocsTree, PromiseRejection>;

/**
 * The prerendered tree of one locale. Closing the dialog or switching the
 * locale interrupts the read. The server renders it as loading.
 */
const docsTreeAtom = Atom.family((locale: Locale) =>
  Atom.make(abortable((signal) => readDocsTree(locale, signal))).pipe(
    Atom.withServerValueInitial,
  ),
);

const noTreeAtom = Atom.readable((): TreeResult => AsyncResult.initial());

/**
 * The docs layout already holds the tree. Elsewhere, read the prerendered
 * file when the dialog opens.
 */
function useDocsTree(locale: Locale) {
  const layoutTree = useMatch({
    from: "/{-$lang}/docs",
    shouldThrow: false,
  })?.loaderData;
  const atom: Atom.Atom<TreeResult> = layoutTree
    ? noTreeAtom
    : docsTreeAtom(locale);
  const result = useAtomValue(atom);
  // Without the tree, the dialog shows no suggestions.
  return (
    layoutTree ?? (AsyncResult.isSuccess(result) ? result.value : undefined)
  );
}

export default function LocalizedSearchDialog(props: SharedProps) {
  const locale = useLocale();
  return <SearchForLocale key={locale} {...props} locale={locale} />;
}

function SearchForLocale({
  locale,
  ...props
}: SharedProps & { locale: Locale }) {
  const tree = useDocsTree(locale);
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const { retry, ...search } = useDocsSearch(locale);
  const suggestions = useMemo(
    () =>
      tree &&
      findTreePages(tree, locale, suggestedPaths).map(({ title, url }) => ({
        id: url,
        type: "page" as const,
        content: title,
        url,
      })),
    [tree, locale],
  );
  return (
    <SearchDialog {...props} {...search}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput ref={input} />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList defaultItems={suggestions ?? null} />
        {search.error && (
          <div className="flex justify-end px-3 pb-3">
            <Button
              variant="outline"
              disabled={search.isLoading}
              onClick={() => {
                input.current?.focus();
                retry();
              }}
            >
              {t("common.tryAgain")}
            </Button>
          </div>
        )}
      </SearchDialogContent>
    </SearchDialog>
  );
}
