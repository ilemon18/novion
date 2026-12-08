import { useState } from "react";
import { CloudOff, FolderOpen, Loader2, RefreshCw, Settings } from "lucide-react";
import { api, errorMessage } from "@/lib/tauri";
import { useWorkspace } from "@/store/workspace";
import { useStorage } from "@/store/storage";
import { useUi } from "@/store/ui";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";

/**
 * Blocking screen shown when the selected workspace root cannot be opened.
 * It deliberately never falls back to the local folder on its own: switching
 * storage is a user decision with merge/overwrite consequences.
 */
export function StorageUnavailable() {
  const t = useT();
  const fatal = useWorkspace((s) => s.fatal);
  const init = useWorkspace((s) => s.init);
  const adopt = useWorkspace((s) => s.adopt);
  const clearFatal = useWorkspace((s) => s.clearFatal);
  const notify = useUi((s) => s.notify);
  const setSettingsOpen = useUi((s) => s.setSettingsOpen);
  const setSettingsSection = useUi((s) => s.setSettingsSection);
  const [busy, setBusy] = useState(false);

  const retry = () => {
    clearFatal();
    void init();
  };

  const useLocal = async () => {
    setBusy(true);
    try {
      const result = await api.useLocalStorage();
      adopt(result.workspace, result.root);
      void useStorage.getState().load();
      clearFatal();
      notify(t("Using the local workspace"), { tone: "success" });
    } catch (err) {
      notify(errorMessage(err), { tone: "error", timeout: 7000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-1 items-center justify-center px-8">
      <div className="w-full max-w-[520px] rounded-xl border border-border bg-card px-6 py-6">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50">
            <CloudOff className="size-5 text-muted-foreground" strokeWidth={1.7} />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-[15px] font-medium">{t("The workspace is not available")}</h1>
            <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
              {t(
                "The selected storage location cannot be opened right now. Reconnect it and retry, or explicitly switch to the local workspace.",
              )}
            </p>
            {fatal?.message && (
              <p className="mt-2 break-words rounded-md bg-muted/50 px-2 py-1.5 font-mono text-[10.5px] text-muted-foreground">
                {fatal.message}
              </p>
            )}
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="default" onClick={retry}>
            <RefreshCw className="size-3.5" />
            {t("Retry")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void useLocal()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <FolderOpen className="size-3.5" />}
            {t("Use local storage")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setSettingsSection("storage");
              setSettingsOpen(true);
            }}
          >
            <Settings className="size-3.5" />
            {t("Storage settings")}
          </Button>
        </div>
      </div>
    </div>
  );
}
