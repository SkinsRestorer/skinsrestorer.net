import type { Locale } from "./i18n";
import type { LanguageAnswer } from "./language-suggestion";
import type { StudioEntry } from "./studio";
import type { FailureKind } from "./studio-generation";
import type { UploadMethod } from "./studio-options";
import type { StudioPurpose } from "./studio-search";

/** Where an outbound link leads, shared with the other SRTeam sites. */
export type OutboundCategory =
  | "proxy"
  | "account"
  | "sponsor"
  | "social"
  | "docs"
  | "other";

/**
 * Every custom PostHog event the site sends, with its properties. Names
 * follow `object_action` in the past tense. Events sent before December 2026
 * use older names: docs_page_rated was on_rate_docs,
 * language_suggestion_answered was language_suggestion, and
 * skin_library_action_completed was skin_library_action. Query both names
 * for history across the rename.
 */
export interface AnalyticsEvents {
  docs_page_rated: {
    url: string;
    version: string;
    opinion: "good" | "bad";
    message: string;
  };
  language_suggestion_answered: {
    from: Locale;
    to: Locale;
    outcome: LanguageAnswer;
  };
  skin_result_copy_completed: {
    item: "command" | "texture";
    success: boolean;
    request_id: string;
  };
  skin_command_generated: {
    failure_kind: FailureKind | null;
    /** Opaque and local to this design, including retries, lookups and copies. */
    request_id: string;
    route: "axolotl" | "mineskin_key" | "mineskin_anonymous";
    requested_cape: boolean;
    operation: "upload" | "check_status" | "retry_without_cape" | "resubmit";
    outcome: "failed" | "done" | "stopped";
    command: StudioPurpose;
    method: UploadMethod;
    cape: boolean;
    page: StudioEntry;
    duration_ms: number;
  };
  skin_library_action_completed: {
    action:
      | "select"
      | "download"
      | "rename"
      | "duplicate"
      | "remove"
      | "restore"
      | "revert"
      | "undo_revert"
      | "remove_damaged";
  };
  skin_edit_opened: { page: StudioEntry };
  editor_opened: { source: "draft" | "texture_url" | "template" };
  editor_saved: { kind: "save" | "copy"; kept: boolean };
  editor_handoff_completed: { target: "generator" | "upload" };
  editor_exported_png: undefined;
  editor_check_fix_applied: { issue: string };
  outbound_link_clicked: {
    /** A stable slug for a known destination, otherwise null. */
    partner_id: string | null;
    link_domain: string;
    category: OutboundCategory;
    placement: string;
    /** 1-based position in a list of links, or null outside a list. */
    position: number | null;
    in_stock: boolean | null;
    is_affiliate: boolean;
  };
}

export type AnalyticsEvent = keyof AnalyticsEvents;

/** Events without properties take none; all others require theirs. */
export type AnalyticsProperties<E extends AnalyticsEvent> =
  AnalyticsEvents[E] extends undefined ? [] : [properties: AnalyticsEvents[E]];
