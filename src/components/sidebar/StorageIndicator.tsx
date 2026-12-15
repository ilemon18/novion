import { Cloud, Laptop, Wifi } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { storageLocationOf } from "@/lib/storage-location";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { useRemote } from "@/store/remote";
import { useStorage } from "@/store/storage";
import { useUi } from "@/store/ui";
import { useWorkspace } from "@/store/workspace";

/**
 * The sidebar footer's "where does this workspace live?" indicator.
 *
 * A full path is hard to scan and almost always truncated, so the footer shows
 * a storage type instead: a laptop for the local Documents folder, a cloud for
 * iCloud Drive, and a signal icon plus the host name for a remote workspace.
 * The exact path stays available in the tooltip. Clicking opens the matching
 * settings page (storage, or sharing for a remote host).
 */
export function StorageIndicator() {
  const t = useT();
  const rootPath = useWorkspace((s) => s.rootPath);
  const remote = useRemote((s) => s.status);
  const remoteLoading = useRemote((s) => s.loading);
  const info = useStorage((s) => s.info);

  const remoteConnected = !!remote?.connected;
  // `rootPath` is set before the storage probe finishes, so prefer it for the
  // local kind and keep the probe as a fallback for the brief boot window.
  const location =
    rootPath || !info ? storageLocationOf(rootPath) : info.storage;

  // wait for the remote probe before classifying: a persisted remote session
  // would otherwise look like a local path for one frame
  if (remoteLoading || (!remoteConnected && !rootPath)) return null;

  const kind = remoteConnected ? "remote" : location;
  const hostName = remote?.hostName ?? null;
  const label =
    kind === "remote"
      ? hostName
        ? `${t("Remote")} · ${hostName}`
        : t("Remote")
      : kind === "icloud"
        ? t("iCloud Drive")
        : t("On this computer");
  const Icon = kind === "remote" ? Wifi : kind === "icloud" ? Cloud : Laptop;
  const troubled = remoteConnected && !!remote?.error;

  const openSettings = () => {
    const ui = useUi.getState();
    ui.setSettingsSection(remoteConnected ? "sharing" : "storage");
    ui.setSettingsOpen(true);
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-no-window-drag
          onClick={openSettings}
          aria-label={`${t("Storage")}: ${label}`}
          className={cn(
            "flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] transition-colors hover:bg-sidebar-hover",
            troubled
              ? "text-amber-600 dark:text-amber-300"
              : kind === "remote"
                ? "text-brand"
                : "text-muted-foreground/80 hover:text-foreground/80",
          )}
        >
          <Icon className="size-3.5 shrink-0 opacity-90" strokeWidth={1.9} />
          <span className="min-w-0 truncate">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" className="max-w-[320px]">
        <div className="text-[11.5px] font-medium">
          {remoteConnected
            ? hostName
              ? t("Connected to {name}", { name: hostName })
              : t("Remote")
            : label}
        </div>
        {remoteConnected ? (
          <>
            {remote?.workspaceName && (
              <div className="mt-0.5 text-[10.5px] leading-relaxed opacity-75">
                {remote.workspaceName}
              </div>
            )}
            {remote?.rootPath && (
              <div className="mt-0.5 break-all font-mono text-[10px] leading-relaxed opacity-60">
                {remote.rootPath}
              </div>
            )}
          </>
        ) : (
          <div className="mt-0.5 break-all font-mono text-[10px] leading-relaxed opacity-60">
            {rootPath}
          </div>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
