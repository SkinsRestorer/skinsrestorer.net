import { RegistryContext, useAtomMount } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useContext, useMemo, useState } from "react";
import { appRuntime } from "../atom-runtime";
import type { Job, LatestTask } from "../latest-effect";

/**
 * Jobs run on `appRuntime`. Unmounting the component releases the atom and
 * interrupts its job.
 */
const latestEffect = () =>
  Atom.setIdleTTL(
    appRuntime.fn((job: Job) => job),
    0,
  );

/**
 * Run one job at a time. A new job, `cancel`, or unmounting interrupts the
 * running one.
 */
export function useLatestEffect(): LatestTask {
  // oxlint-disable-next-line react/hook-use-state -- Each component owns one atom and never replaces it.
  const [atom] = useState(latestEffect);
  const registry = useContext(RegistryContext);
  useAtomMount(atom);
  return useMemo(
    () => ({
      run: (job: Job) => {
        registry.set(atom, job);
      },
      cancel: () => {
        registry.set(atom, Atom.Reset);
      },
    }),
    [atom, registry],
  );
}
