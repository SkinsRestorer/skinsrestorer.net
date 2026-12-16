import { createContext, useContext, useEffect } from "react";

export const PageHydrationContext = createContext<
  ((ready: true) => void) | null
>(null);

// The document can hydrate while the router's Suspense boundary still shows
// server text. Allow browser translation only once the page itself commits.
export function usePageHydration() {
  const markReady = useContext(PageHydrationContext);
  useEffect(() => {
    markReady?.(true);
  }, [markReady]);
}
