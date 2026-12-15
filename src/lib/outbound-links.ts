import { Option } from "effect";
import type { AnalyticsEvents, OutboundCategory } from "./analytics-events";

type OutboundClick = AnalyticsEvents["outbound_link_clicked"];

/**
 * Find where a path on this site redirects to, such as getSiteRedirect. The
 * caller passes it in, so this module does not read the configured links.
 */
type ResolveRedirect = (
  pathname: string,
) => { destination: string } | undefined;

interface Destination {
  id: string;
  category: OutboundCategory;
}

// Known destinations by domain. A subdomain matches its parent unless it has
// its own entry, so docs.papermc.io is docs and hangar.papermc.io a download.
const destinations: Record<string, Destination> = {
  "enderdash.com": { id: "enderdash", category: "sponsor" },
  "discord.com": { id: "discord", category: "social" },
  "discord.gg": { id: "discord", category: "social" },
  "github.com": { id: "github", category: "social" },
  "modrinth.com": { id: "modrinth", category: "other" },
  "spigotmc.org": { id: "spigotmc", category: "other" },
  "hangar.papermc.io": { id: "hangar", category: "other" },
  "polymart.org": { id: "polymart", category: "other" },
  "bstats.org": { id: "bstats", category: "other" },
  "ko-fi.com": { id: "ko-fi", category: "other" },
  "nowpayments.io": { id: "nowpayments", category: "other" },
  "mineskin.org": { id: "mineskin", category: "account" },
  "docs.mineskin.org": { id: "mineskin", category: "docs" },
  "papermc.io": { id: "papermc", category: "docs" },
};

const parseUrl = Option.liftThrowable(
  (href: string, base: string) => new URL(href, base),
);

function findDestination(domain: string): Destination | undefined {
  for (
    let name = domain;
    name.includes(".");
    name = name.slice(name.indexOf(".") + 1)
  ) {
    const found = destinations[name];
    if (found) return found;
  }
  return undefined;
}

/**
 * Describe a link that leaves the site, or return undefined for a link that
 * stays on it. Shortcuts such as /discord and /modrinth redirect to another
 * site, so they count as outbound links to that site.
 */
export function classifyOutboundLink(
  href: string,
  pageUrl: string,
  resolveRedirect: ResolveRedirect,
): Pick<OutboundClick, "partner_id" | "link_domain" | "category"> | undefined {
  const parsed = parseUrl(href, pageUrl);
  if (Option.isNone(parsed)) return undefined;
  let url = parsed.value;
  if (url.origin === new URL(pageUrl).origin) {
    const redirect = resolveRedirect(url.pathname);
    if (!redirect) return undefined;
    url = new URL(redirect.destination, url);
    if (url.origin === new URL(pageUrl).origin) return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const domain = url.hostname.replace(/^www\./u, "");
  const destination = findDestination(domain);
  return {
    partner_id: destination?.id ?? null,
    link_domain: domain,
    category: destination?.category ?? "other",
  };
}

/**
 * Name the part of the page a link sits in. An ancestor with
 * `data-analytics-placement` names it; otherwise the nearest landmark does.
 */
function linkPlacement(link: Element): string {
  const named = link.closest<HTMLElement>("[data-analytics-placement]");
  if (named?.dataset["analyticsPlacement"])
    return named.dataset["analyticsPlacement"];
  if (link.closest("header, nav")) return "header";
  if (link.closest("footer")) return "footer";
  if (link.closest("aside")) return "sidebar";
  if (link.closest("main, article")) return "content";
  return "page";
}

/**
 * Describe a click on a link that leaves the site, or return undefined when
 * the click is not on such a link.
 */
function outboundClick(
  target: EventTarget | null,
  pageUrl: string,
  resolveRedirect: ResolveRedirect,
): OutboundClick | undefined {
  if (!(target instanceof Element)) return undefined;
  const link = target.closest("a[href]");
  const href = link?.getAttribute("href");
  if (!link || !href) return undefined;
  const destination = classifyOutboundLink(href, pageUrl, resolveRedirect);
  if (!destination) return undefined;
  return {
    ...destination,
    placement: linkPlacement(link),
    position: null,
    in_stock: null,
    // The site has no affiliate links; the sponsor link is a paid placement.
    is_affiliate: false,
  };
}

/**
 * Report clicks on outbound links, including middle clicks that open a new
 * tab. The listener runs in the capture phase, so it sees the click before a
 * same-tab navigation starts.
 */
export function trackOutboundLinks(
  resolveRedirect: ResolveRedirect,
  send: (properties: OutboundClick) => void,
) {
  const listener = (event: MouseEvent) => {
    if (event.button !== 0 && event.button !== 1) return;
    const click = outboundClick(event.target, location.href, resolveRedirect);
    if (click) send(click);
  };
  document.addEventListener("click", listener, { capture: true });
  document.addEventListener("auxclick", listener, { capture: true });
}
