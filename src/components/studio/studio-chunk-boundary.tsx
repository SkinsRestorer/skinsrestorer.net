import { CatchBoundary } from "@tanstack/react-router";
import { createContext, useContext, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { analytics } from "@/lib/analytics";
import { useT } from "@/lib/i18n-react";

const ExitEditor = createContext<(() => void) | undefined>(undefined);

// A tab can outlive a deployment. Leave the upload, download and library
// controls mounted so a failed lazy import never forces a visitor to lose work.
export function StudioChunkBoundary({
  children,
  onExit,
}: {
  children: ReactNode;
  onExit?: () => void;
}) {
  return (
    <ExitEditor value={onExit}>
      <CatchBoundary
        getResetKey={() => 0}
        onCatch={(error) => {
          void analytics.captureException(error);
        }}
        errorComponent={StudioError}
      >
        {children}
      </CatchBoundary>
    </ExitEditor>
  );
}

function StudioError() {
  const t = useT();
  const onExit = useContext(ExitEditor);
  return (
    <div role="alert" className="flex flex-col items-center gap-2">
      <p>{t("common.pleaseReloadPageTryAgain")}</p>
      <div className="flex gap-2">
        {onExit && (
          <Button type="button" variant="outline" onClick={onExit}>
            {t("common.close")}
          </Button>
        )}
        <Button
          type="button"
          onClick={() => {
            globalThis.location.reload();
          }}
        >
          {t("common.reloadPage")}
        </Button>
      </div>
    </div>
  );
}
