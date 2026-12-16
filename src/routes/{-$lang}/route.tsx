import { createFileRoute, Outlet } from "@tanstack/react-router";
import { runHttpEffect } from "@/lib/effect-http";
import { checkPageLocale } from "@/lib/route-guards";

export const Route = createFileRoute("/{-$lang}")({
  beforeLoad: ({ params, location }) =>
    runHttpEffect(checkPageLocale(params.lang, location)),
  component: Outlet,
});
