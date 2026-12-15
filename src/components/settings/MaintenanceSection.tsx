import { useCallback, useEffect, useState } from "react";
import { Eraser, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api, errorMessage, type UnusedAsset } from "@/lib/tauri";
import { formatBytes } from "@/lib/export-actions";
import { useUi } from "@/store/ui";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

/** The four retention choices offered in settings; `0` means "never". */
const RETENTION = [7, 14, 30, 0] as const;

/**
 * Data-lifecycle controls: how long the trash keeps deleted notes, and what to
 * do with files left behind in `assets/` after a note was rewritten.
 *
 * Both actions are recoverable: retention only removes what is already in the
 * trash, and cleanup moves files to `assets/.trash/` (emptied after a week).
 */
export function MaintenanceSection() {
  const t = useT();
  const [retention, setRetention] = useState<number | null>(null);
  const [savingRetention, setSavingRetention] = useState(false);
  const [unused, setUnused] = useState<UnusedAsset[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);

  const scan = useCallback(async () => {
    setScanning(true);
    try {
      setUnused(await api.listUnusedAssets());
    } catch (err) {
      useUi.getState().notify(errorMessage(err), { tone: "error", timeout: 7000 });
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void api
      .getTrashRetention()
      .then(setRetention)
      .catch(() => setRetention(30));
    void scan();
  }, [scan]);

  const chooseRetention = async (days: number) => {
    if (retention === days || savingRetention) return;
    setSavingRetention(true);
    try {
      setRetention(await api.setTrashRetention(days));
    } catch (err) {
      useUi.getState().notify(errorMessage(err), { tone: "error", timeout: 7000 });
    } finally {
      setSavingRetention(false);
    }
  };

  const total = unused?.reduce((sum, file) => sum + file.bytes, 0) ?? 0;

  const clean = () => {
    if (!unused?.length) return;
    useUi.getState().askConfirm({
      title: t("Unused files"),
      description: t(
        "Move {count} unused files ({size}) to the trash? They stay recoverable for a week.",
        { count: unused.length, size: formatBytes(total) },
      ),
      confirmLabel: t("Clean up"),
      onConfirm: () => {
        setCleaning(true);
        void api
          .cleanUnusedAssets()
          .then((result) => {
            useUi.getState().notify(
              t("Removed {count} unused files ({size})", {
                count: result.count,
                size: formatBytes(result.bytes),
              }),
              { tone: "success" },
            );
            return scan();
          })
          .catch((err) => {
            useUi.getState().notify(errorMessage(err), { tone: "error", timeout: 7000 });
          })
          .finally(() => setCleaning(false));
      },
    });
  };

  return (
    <div className="mt-4 space-y-3">
      <div className="rounded-lg border border-border/70 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Trash2
            className="mt-[2px] size-4.5 shrink-0 text-muted-foreground"
            strokeWidth={1.8}
          />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium">{t("Trash retention")}</div>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">
              {t(
                "Deleted permanently after this window. Attachments stay recoverable for another week.",
              )}
            </p>
            <div className="mt-2 flex flex-wrap gap-1">
              {RETENTION.map((days) => {
                const active = retention === days;
                return (
                  <button
                    key={days}
                    type="button"
                    disabled={retention === null || savingRetention}
                    aria-pressed={active}
                    onClick={() => void chooseRetention(days)}
                    className={cn(
                      "rounded-md border px-2 py-1 text-[11.5px] transition-colors disabled:opacity-60",
                      active
                        ? "border-brand/60 bg-brand-soft text-brand"
                        : "border-border text-muted-foreground hover:bg-accent/60",
                    )}
                  >
                    {days === 0 ? t("Never") : t("{count} days", { count: days })}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-border/70 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Eraser
            className="mt-[2px] size-4.5 shrink-0 text-muted-foreground"
            strokeWidth={1.8}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-[12.5px] font-medium">{t("Unused files")}</span>
              {unused && unused.length > 0 && (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {unused.length} · {formatBytes(total)}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">
              {scanning
                ? t("Scanning…")
                : unused?.length
                  ? t("Files nothing references any more. Cleaning moves them to the trash.")
                  : t("Everything in this workspace is in use.")}
            </p>
            <div className="mt-2 flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={scanning || cleaning}
                onClick={() => void scan()}
              >
                {scanning ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <RefreshCw className="size-4" />
                )}
                {t("Scan")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!unused?.length || scanning || cleaning}
                onClick={clean}
              >
                {cleaning ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Eraser className="size-4" />
                )}
                {t("Clean up")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
