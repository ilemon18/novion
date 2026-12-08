import { useState } from "react";
import { AlertTriangle, ArchiveRestore, FolderOpen, History, RotateCcw } from "lucide-react";
import { api, errorMessage } from "@/lib/tauri";
import { useUi } from "@/store/ui";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { VersionHistoryDialog } from "./VersionHistoryDialog";

interface Props {
  docId: string;
  message: string;
  onRetry: () => void;
  onRestored: () => void;
}

/**
 * Shown instead of the editor when a document file exists but cannot be read.
 * No editor is mounted here on purpose: mounting an empty body would let the
 * autosave overwrite the file the user is trying to recover.
 */
export function DocRecovery({ docId, message, onRetry, onRestored }: Props) {
  const t = useT();
  const notify = useUi((s) => s.notify);
  const openHistory = useUi((s) => s.openHistory);
  const [restoring, setRestoring] = useState(false);

  const restoreBackup = async () => {
    setRestoring(true);
    try {
      await api.restoreDocBackup(docId);
      notify(t("Restored the previous backup"), { tone: "success" });
      onRestored();
    } catch (err) {
      notify(errorMessage(err), { tone: "error", timeout: 7000 });
    } finally {
      setRestoring(false);
    }
  };

  const revealFolder = () => {
    void api.revealStorageFolder().catch((err) => {
      notify(errorMessage(err), { tone: "error", timeout: 7000 });
    });
  };

  return (
    <div className="flex h-full min-w-0 flex-1 items-center justify-center px-8 py-10">
      <div className="w-full max-w-[520px] rounded-xl border border-warning/40 bg-warning/10 px-5 py-5">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-warning/40 bg-background/60">
            <AlertTriangle className="size-4.5 text-warning" strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-medium">{t("This note could not be read")}</div>
            <p className="mt-1 break-words text-[12px] leading-relaxed text-muted-foreground">
              {t(
                "Autosave is paused so the damaged file is not overwritten. Restore the previous backup, or choose a version from history.",
              )}
            </p>
            <p className="mt-2 break-words rounded-md bg-background/50 px-2 py-1.5 font-mono text-[10.5px] text-muted-foreground">
              {message}
            </p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="default" onClick={onRetry}>
            <RotateCcw className="size-3.5" />
            {t("Retry")}
          </Button>
          <Button size="sm" variant="outline" disabled={restoring} onClick={() => void restoreBackup()}>
            <ArchiveRestore className="size-3.5" />
            {restoring ? t("Restoring…") : t("Restore backup")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => openHistory(docId)}>
            <History className="size-3.5" />
            {t("Version history")}
          </Button>
          <Button size="sm" variant="ghost" onClick={revealFolder}>
            <FolderOpen className="size-3.5" />
            {t("Open folder")}
          </Button>
        </div>
      </div>
      <VersionHistoryDialog docId={docId} onRestored={onRestored} />
    </div>
  );
}
