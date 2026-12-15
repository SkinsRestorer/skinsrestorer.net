import { Callout } from "fumadocs-ui/components/callout";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/page";
import { CalendarCheck, Layers, Tag } from "lucide-react";
import { DateTime } from "effect";
import { type KeyboardEvent, use } from "react";
import { DocsLink, PageLinks } from "@/components/docs-link";
import { EnderDashSponsor } from "@/components/enderdash-sponsor";
import { Feedback } from "@/components/feedback";
import { LLMCopyButton, ViewOptions } from "@/components/page-actions";
import { docsClient } from "@/lib/docs-collection";
import type { ResolvedLink } from "@/lib/docs-links";
import type { Locale } from "@/lib/i18n";
import { useLocale, useT } from "@/lib/i18n-react";
import { getMDXComponents } from "@/mdx-components";

export interface FooterLink {
  url: string;
  name: string;
  description?: string;
}

export interface DocsPageData {
  path: string;
  url: string;
  title: string;
  description: string;
  full?: boolean;
  version: string;
  appliesTo: string;
  reviewed: string;
  links: Record<string, ResolvedLink>;
  contentLocale: Locale;
  neighbours: {
    previous?: FooterLink;
    next?: FooterLink;
  };
}

const mdxComponents = getMDXComponents({ a: DocsLink });

// Format in UTC so the server and the browser render the same date.
function formatReviewedDate(date: string, locale: Locale) {
  return DateTime.formatUtc(DateTime.makeUnsafe(`${date}T00:00:00Z`), {
    dateStyle: "medium",
    locale,
  });
}

const repositoryUrl = "https://github.com/SkinsRestorer/skinsrestorer.net";

/** Open the documentation correction form with the page's source file filled in. */
function reportIssueUrl(sourceUrl: string, title: string) {
  return `${repositoryUrl}/issues/new?${new URLSearchParams({
    template: "documentation.yml",
    title: `Docs: ${title}`,
    location: sourceUrl,
  })}`;
}

// The mobile table of contents is a disclosure without Escape handling.
function closeTocPopoverOnEscape(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Escape") return;
  const trigger = event.currentTarget.querySelector<HTMLElement>(
    "[data-toc-popover-trigger][aria-expanded='true']",
  );
  if (!trigger) return;
  event.preventDefault();
  trigger.click();
  trigger.focus();
}

/**
 * The MDX renderer and its page chrome. Only the docs route imports this
 * module, so other pages do not download it.
 */
export function DocsPageContent(page: DocsPageData) {
  const content = docsClient.getPage(page.path);
  // A render error reaches the route's React error boundary, which shows the error page.
  // oxlint-disable-next-line effect-native/no-throw -- React reports render failures only through a thrown error.
  if (!content) throw new Error(`Missing docs content for ${page.path}`);
  const { toc } = use(content.load());
  const MdxContent = content.body;
  const t = useT();
  const locale = useLocale();
  const sourceUrl = `${repositoryUrl}/blob/main/content/docs/${page.path}`;
  return (
    <DocsPage
      toc={toc}
      full={page.full}
      // The skip link targets this article, so it must accept focus.
      tabIndex={-1}
      className="outline-none"
      tableOfContent={{
        style: "clerk",
        container: { role: "navigation", "aria-labelledby": "toc-title" },
      }}
      tableOfContentPopover={{
        container: {
          role: "navigation",
          "aria-label": t("common.page"),
          onKeyDown: closeTocPopoverOnEscape,
        },
        trigger: {
          className:
            "focus-visible:ring-2 focus-visible:ring-fd-ring focus-visible:ring-inset",
        },
      }}
      footer={{ items: page.neighbours }}
    >
      {page.contentLocale !== locale && (
        <Callout type="info" className="my-0">
          {t("common.pageAvailableEnglish")}
        </Callout>
      )}
      <div className="flex flex-col gap-2">
        <DocsTitle
          lang={page.contentLocale}
          className="text-3xl font-bold tracking-tight text-balance sm:text-4xl"
        >
          {page.title}
        </DocsTitle>
        <DocsDescription
          lang={page.contentLocale}
          className="mb-2 text-base sm:text-lg"
        >
          {page.description}
        </DocsDescription>
        {/* Page facts and actions share one row, so the article starts
            higher. The actions wrap below the facts on narrow screens. */}
        <div className="flex flex-row flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b pb-4">
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fd-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Tag aria-hidden="true" className="size-3.5" />
              SkinsRestorer {page.version}
            </span>
            <span
              lang={page.contentLocale}
              className="inline-flex items-center gap-1.5"
            >
              <Layers aria-hidden="true" className="size-3.5" />
              {page.appliesTo}
            </span>
            <span className="inline-flex items-center gap-1">
              <CalendarCheck aria-hidden="true" className="size-3.5" />
              {t("common.reviewed")}{" "}
              <time dateTime={page.reviewed}>
                {formatReviewedDate(page.reviewed, locale)}
              </time>
            </span>
          </p>
          <div className="flex flex-row items-center gap-2">
            <LLMCopyButton markdownUrl={`${page.url}.mdx`} />
            <ViewOptions
              markdownUrl={`https://skinsrestorer.net${page.url}.mdx`}
              githubUrl={sourceUrl}
            />
          </div>
        </div>
      </div>
      <DocsBody className="docs-article" lang={page.contentLocale}>
        <PageLinks links={page.links}>
          <MdxContent components={mdxComponents} />
        </PageLinks>
      </DocsBody>
      <Feedback
        key={page.url}
        url={page.url}
        version={page.version}
        reportUrl={reportIssueUrl(sourceUrl, page.title)}
      />
      <EnderDashSponsor placement="docs-footer" />
    </DocsPage>
  );
}
