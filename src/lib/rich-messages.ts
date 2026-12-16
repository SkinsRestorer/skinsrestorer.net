import type { ReactNode } from "react";
import type { MessageKey } from "./messages";

/**
 * The tags and `{placeholders}` of each message that `t.rich` renders.
 * `bun run i18n:check` fails when a list differs from the English message.
 */
export const richMessages = {
  "capes.mineskinCoupon": ["code", "link"],
  "common.sponsoredByEnderDash": ["link"],
  "consent.allowAnalyticsDetails": ["policy"],
  "feedback.cannotReplyAskDiscord": ["discord"],
  "home.faqFreeAnswer": ["github", "plans"],
  "home.faqHelpAnswer": ["discord", "guides", "issues"],
  "home.faqIntro": ["docs"],
  "home.faqSkinFileAnswer": ["command", "generator", "upload"],
  "pricing.onlyMembershipGrantsPerks": ["strong"],
  "pricing.supporterPerksDiscord": ["discord"],
  "studio.draftChanged": ["name", "time"],
} as const satisfies Partial<Record<MessageKey, readonly string[]>>;

export type RichMessageKey = keyof typeof richMessages;

export type RichWrapper = (children: ReactNode) => ReactNode;

type Placeholder = "name" | "time" | "command" | "code";

/** Call tag renderers with translated children. Insert placeholders unchanged. */
export type RichMessageValues<K extends RichMessageKey> = {
  readonly [P in (typeof richMessages)[K][number]]: P extends Placeholder
    ? ReactNode
    : RichWrapper;
};
