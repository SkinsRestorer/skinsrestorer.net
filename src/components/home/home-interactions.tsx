"use client";

import { Effect } from "effect";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { flash, writeClipboardText } from "@/lib/clipboard";
import { useLatestEffect } from "@/lib/hooks/use-latest-effect";
import { useT } from "@/lib/i18n-react";

export function CopyCommand({ command }: { command: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  // A new copy or unmounting stops the confirmation timer.
  const task = useLatestEffect();

  function copy() {
    task.run(
      writeClipboardText(command).pipe(
        Effect.matchEffect({
          onSuccess: () => flash(setCopied, "2 seconds"),
          onFailure: () =>
            Effect.sync(() => {
              toast.error(t("home.copyFailedSelectCommandCopyManually"));
            }),
        }),
      ),
    );
  }

  // The status sits outside the button because button content is not announced as a live region.
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={copy}
        aria-label={t("home.copyCommand", { command })}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </Button>
      <output className="sr-only">
        {copied ? t("common.copiedClipboard") : ""}
      </output>
    </>
  );
}

export function HomeFaq({
  items,
}: {
  items: { question: string; answer: React.ReactNode }[];
}) {
  return (
    <Accordion className="w-full">
      {items.map((item) => (
        <AccordionItem key={item.question} value={item.question}>
          <AccordionTrigger>{item.question}</AccordionTrigger>
          <AccordionContent hiddenUntilFound className="text-muted-foreground">
            {item.answer}
          </AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  );
}
