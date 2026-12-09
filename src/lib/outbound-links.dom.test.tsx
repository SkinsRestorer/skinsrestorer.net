import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { EnderDashSponsor } from "@/components/enderdash-sponsor";
import { render, registerDom } from "@/test/dom";
import type { AnalyticsEvents } from "./analytics-events";
import { classifyOutboundLink, trackOutboundLinks } from "./outbound-links";

registerDom();

const page = "https://skinsrestorer.net/docs/installation";

// The site's shortcuts, as getSiteRedirect resolves them.
const shortcuts: Record<string, string> = {
  "/discord": "https://discord.com/invite/aKm3B52",
  "/es/modrinth": "https://modrinth.com/plugin/skinsrestorer",
  "/donate": "/pricing",
};
const resolve = (pathname: string) => {
  const destination = shortcuts[pathname];
  return destination === undefined ? undefined : { destination };
};
const classify = (href: string) => classifyOutboundLink(href, page, resolve);

test("known destinations get a stable id and category", () => {
  assert.deepEqual(
    classify("https://www.spigotmc.org/resources/skinsrestorer.2124"),
    { partner_id: "spigotmc", link_domain: "spigotmc.org", category: "other" },
  );
  assert.deepEqual(classify("https://enderdash.com/?utm_source=x"), {
    partner_id: "enderdash",
    link_domain: "enderdash.com",
    category: "sponsor",
  });
  // A subdomain with its own entry wins over its parent domain.
  assert.equal(classify("https://hangar.papermc.io/x")?.partner_id, "hangar");
  assert.equal(classify("https://docs.papermc.io/paper")?.category, "docs");
});

test("site shortcuts count as links to the site they redirect to", () => {
  assert.deepEqual(classify("/discord"), {
    partner_id: "discord",
    link_domain: "discord.com",
    category: "social",
  });
  assert.equal(classify("/es/modrinth")?.partner_id, "modrinth");
});

test("links that stay on the site or are not web pages are ignored", () => {
  assert.equal(classify("/docs/features"), undefined);
  // /donate redirects to the pricing page on this site.
  assert.equal(classify("/donate"), undefined);
  assert.equal(classify("mailto:team@example.org"), undefined);
});

test("unknown sites are reported without a partner id", () => {
  assert.deepEqual(classify("https://example.org/a"), {
    partner_id: null,
    link_domain: "example.org",
    category: "other",
  });
});

let sent: AnalyticsEvents["outbound_link_clicked"][] = [];

before(() => {
  trackOutboundLinks(resolve, (properties) => {
    sent.push(properties);
  });
  // Keep happy-dom from following the links.
  document.addEventListener("click", (event) => {
    event.preventDefault();
  });
});

beforeEach(() => {
  sent = [];
});

test("a click on the sponsor link reports the sponsor and its placement", () => {
  const view = render(<EnderDashSponsor placement="docs-footer" />);
  const link = view.container.querySelector("a");
  assert.ok(link);
  link.click();
  view.unmount();
  assert.deepEqual(sent, [
    {
      partner_id: "enderdash",
      link_domain: "enderdash.com",
      category: "sponsor",
      placement: "sponsor_docs_footer",
      position: null,
      in_stock: null,
      is_affiliate: false,
    },
  ]);
});

test("middle clicks count, right clicks and internal links do not", () => {
  const view = render(
    <footer>
      <a href="/discord">Discord</a>
      <a href="/docs">Docs</a>
    </footer>,
  );
  const [discord, docs] = view.container.querySelectorAll("a");
  assert.ok(discord && docs);
  discord.dispatchEvent(
    new MouseEvent("auxclick", { bubbles: true, button: 1 }),
  );
  discord.dispatchEvent(
    new MouseEvent("auxclick", { bubbles: true, button: 2 }),
  );
  docs.click();
  view.unmount();
  assert.deepEqual(
    sent.map((click) => [click.partner_id, click.placement]),
    [["discord", "footer"]],
  );
});
