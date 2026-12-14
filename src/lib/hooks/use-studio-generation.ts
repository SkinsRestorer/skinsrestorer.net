import { useEffect, useState, useSyncExternalStore } from "react";
import { uploadMineSkinFileEffect } from "../mineskin";
import { StudioGeneration } from "../studio-generation";

/** The Studio's generation. Leaving the page stops waiting for an upload. */
export function useStudioGeneration() {
  // oxlint-disable-next-line react/hook-use-state -- This value uses lazy initialization and has no setter.
  const [generation] = useState(
    () => new StudioGeneration(uploadMineSkinFileEffect),
  );
  useSyncExternalStore(
    generation.subscribe,
    generation.getSnapshot,
    generation.getSnapshot,
  );
  useEffect(
    () => () => {
      generation.cancel();
    },
    [generation],
  );
  return generation;
}
