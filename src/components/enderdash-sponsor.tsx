import { useT } from "@/lib/i18n-react";
import type { ReactNode } from "react";
import { Image } from "@/components/image";
import { cn } from "@/lib/utils";

function getEnderDashHref(placement: "home" | "docs-footer") {
  const url = new URL("https://enderdash.com");

  url.searchParams.set("utm_source", "skinsrestorer.net");
  url.searchParams.set("utm_medium", placement);
  url.searchParams.set("utm_campaign", "sponsored-shoutout");

  return url.toString();
}

export function EnderDashSponsor({
  placement,
  className,
}: {
  placement: "home" | "docs-footer";
  className?: string;
}) {
  const t = useT();
  const href = getEnderDashHref(placement);

  return (
    <aside
      className={cn(
        "flex flex-wrap items-center gap-3 border-t py-4 text-sm text-muted-foreground",
        className,
      )}
      aria-label={t("common.sponsor")}
      data-analytics-placement={`sponsor_${placement.replace("-", "_")}`}
    >
      <Image
        src="/assets/sponsors/enderdash-logo.png"
        alt=""
        width={24}
        height={24}
      />
      <p>
        {t.rich("common.sponsoredByEnderDash", {
          link: renderLink(href),
        })}
      </p>
    </aside>
  );
}

function renderLink(href: string) {
  return function sponsoredLink(children: ReactNode) {
    return (
      <a
        href={href}
        rel="sponsored"
        className="font-medium text-foreground underline underline-offset-4"
      >
        {children}
      </a>
    );
  };
}
