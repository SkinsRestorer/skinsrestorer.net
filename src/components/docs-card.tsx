import { cn } from "@/lib/utils";
import { Card } from "fumadocs-ui/components/card";
import { ArrowUpRight } from "lucide-react";
import type { ComponentProps } from "react";

/**
 * Fumadocs gives card titles the same size as their descriptions. A larger,
 * bolder title lets readers scan a grid of cards.
 */
export function DocsCard({ title, ...props }: ComponentProps<typeof Card>) {
  return (
    <Card
      {...props}
      className={cn(
        props.href && "group hover:border-primary/60",
        props.className,
      )}
      title={
        <span className="flex items-start justify-between gap-2 text-base font-semibold tracking-tight">
          {title}
          {props.href && (
            <ArrowUpRight
              aria-hidden="true"
              className="mt-1 size-4 shrink-0 text-primary transition-transform motion-safe:group-hover:-translate-y-0.5"
            />
          )}
        </span>
      }
    />
  );
}
