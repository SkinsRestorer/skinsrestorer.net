"use client";

import { useAtomSet } from "@effect/atom-react";
import { appRuntime } from "@/lib/atom-runtime";
import { abortable } from "@/lib/latest-effect";
import type { MessageKey } from "@/lib/messages";

import { Pause, Play } from "lucide-react";
import { LazyMotion, m, useInView, useReducedMotion } from "motion/react";
import { Effect } from "effect";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import styles from "./minecraft.module.css";
import { useLatestEffect } from "@/lib/hooks/use-latest-effect";
import { useT } from "@/lib/i18n-react";
import { Link } from "fumadocs-core/link";
import { CopyCommand } from "./home-interactions";

interface DemoCommand {
  command: string;
  reply: MessageKey;
  replyClassName?: string | undefined;
  showHead: boolean;
  skin: "applied" | "cleared" | "unchanged";
  description: MessageKey;
}

// Replies match the default English locale of the plugin.
const demoCommands: readonly [DemoCommand, ...DemoCommand[]] = [
  {
    command: "/skin set xknat",
    reply: "home.skinChanged",
    showHead: true,
    skin: "applied",
    description: "home.appliesSkinMinecraftAccountXknat",
  },
  {
    command: "/skins",
    reply: "home.openingSkinsMenu",
    replyClassName: styles["darkGreen"],
    showHead: false,
    skin: "unchanged",
    description: "home.opensMenuSkinsServerHasSaved",
  },
  {
    command: "/skin clear",
    reply: "home.skinWasCleared",
    showHead: false,
    skin: "cleared",
    description: "home.removesSelectionServerThenUsesAccountSkin",
  },
];

const autoplayDelay = 6000;

// The animation features load after the page, so the first paint stays light.
// Until then the elements render in their final state.
const motionFeatures = appRuntime.fn(() =>
  abortable(() => import("./motion-features")).pipe(
    Effect.map((module) => module.default),
  ),
);

function SkinHead() {
  return <span aria-hidden="true" className={styles["head"]} />;
}

export function SkinStage() {
  const t = useT();
  const loadMotionFeatures = useAtomSet(motionFeatures, { mode: "promise" });
  const stageRef = useRef<HTMLDivElement>(null);
  const inView = useInView(stageRef, { margin: "80px" });
  const reduceMotion = useReducedMotion() ?? false;
  const [latest, setLatest] = useState(demoCommands[0]);
  const [cleared, setCleared] = useState(false);
  const [autoplay, setAutoplay] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  function run(command: DemoCommand) {
    setLatest(command);
    if (command.skin !== "unchanged") setCleared(command.skin === "cleared");
  }

  const advance = useEffectEvent((from: DemoCommand) => {
    const index = demoCommands.indexOf(from);
    run(demoCommands[(index + 1) % demoCommands.length] ?? demoCommands[0]);
  });

  // Each command restarts the wait for the next one.
  const autoplayTimer = useLatestEffect();
  useEffect((): (() => void) | undefined => {
    if (!autoplay || reduceMotion || !inView) return undefined;
    autoplayTimer.run(
      Effect.sleep(autoplayDelay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            advance(latest);
          }),
        ),
      ),
    );
    return () => {
      autoplayTimer.cancel();
    };
  }, [autoplay, reduceMotion, inView, latest, autoplayTimer]);

  return (
    <LazyMotion features={loadMotionFeatures} strict>
      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border bg-card p-2 shadow-lg">
        <div
          ref={stageRef}
          className={`${styles["stage"]} relative flex justify-center overflow-hidden rounded-xl`}
        >
          <m.img
            src="/skinsrestorer-character.png"
            alt={t(
              cleared
                ? "home.minecraftCharacterWithoutSelectedSkin"
                : "home.minecraftCharacterWearingSelectedSkin",
            )}
            width={640}
            height={760}
            className={`${styles["character"]} w-auto object-contain`}
            fetchPriority="high"
            animate={{ opacity: cleared ? 0.4 : 1, scale: cleared ? 0.94 : 1 }}
            transition={{ duration: reduceMotion ? 0 : 0.25 }}
          />
          {latest.skin === "unchanged" && (
            <div className="absolute inset-0 flex items-center justify-center bg-background/40">
              <Button
                nativeButton={false}
                onFocus={() => {
                  setAutoplay(false);
                }}
                render={
                  <Link href="/studio?source=gallery">
                    {t("common.browseGallery")}
                  </Link>
                }
              />
            </div>
          )}
          {/* WCAG 2.2.2: the demo moves for more than 5 seconds, so they need a pause control. */}
          <Button
            type="button"
            variant="secondary"
            size="icon-sm"
            onClick={() => {
              setAutoplay((value) => !value);
            }}
            aria-label={
              autoplay ? t("home.pauseAnimation") : t("home.playAnimation")
            }
            className="absolute top-2 right-2 motion-reduce:hidden"
          >
            {autoplay ? (
              <Pause aria-hidden="true" />
            ) : (
              <Play aria-hidden="true" />
            )}
          </Button>

          <div
            className={`${styles["chat"]} absolute inset-x-2 bottom-2 bg-black/75 px-2 py-1 font-mono`}
          >
            <span className="sr-only">{t("home.chat")}</span>
            <span className={styles["yellow"]}>
              [<span className={styles["darkGreen"]}>SkinsRestorer</span>]{" "}
              <span className={latest.replyClassName}>{t(latest.reply)}</span>
            </span>{" "}
            {latest.showHead && <SkinHead />}
          </div>
        </div>
        <div className="flex flex-col gap-2 px-1 pb-1">
          <fieldset className="flex min-w-0 flex-wrap gap-2">
            <legend className="sr-only">{t("home.commandsPreview")}</legend>
            {demoCommands.map((item) => (
              <Button
                key={item.command}
                type="button"
                variant={latest === item ? "default" : "outline"}
                size="sm"
                aria-pressed={latest === item}
                onClick={() => {
                  setAutoplay(false);
                  setAnnouncement(t(item.description));
                  run(item);
                }}
                className="flex-auto"
              >
                <code className="text-xs">{item.command}</code>
              </Button>
            ))}
          </fieldset>
          {/* Every description shares one grid cell, so the row keeps the height of the
            longest one in any locale and autoplay does not move the page below it. */}
          <div className="flex items-center gap-2">
            <div className="grid flex-1 text-sm text-muted-foreground">
              {demoCommands.map((item) => (
                <p
                  key={item.command}
                  className={
                    latest === item
                      ? "[grid-area:1/1]"
                      : "invisible [grid-area:1/1]"
                  }
                >
                  {t(item.description)}
                </p>
              ))}
            </div>
            <CopyCommand key={latest.command} command={latest.command} />
          </div>
        </div>
        {/* Stay mounted and polite so the first picked command is announced, but not autoplay steps. */}
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>
      </div>
    </LazyMotion>
  );
}
