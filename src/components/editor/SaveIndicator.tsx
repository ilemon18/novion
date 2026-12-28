import { useEffect, useState } from "react";
import { saveQueue, type SaveStatus } from "@/lib/save-scheduler";
import { useWorkspace } from "@/store/workspace";
import { useT } from "@/i18n";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

const priority: SaveStatus[] = ["conflict", "error", "retrying", "saving", "dirty", "saved", "idle"];

function statusFor(key: string) {
  const states = [saveQueue.status(key), saveQueue.status(key + ":title")];
  return priority.find(s => states.includes(s)) ?? "idle";
}

function useStatus(key: string) {
  const [status, set] = useState(() => statusFor(key));
  useEffect(() => {
    set(statusFor(key));
    const off = saveQueue.subscribe(k => {
      if (k === key || k === key + ":title") set(statusFor(key));
    });
    return () => { off(); };
  }, [key]);
  return status;
}

export function SaveWarning({ saveKey }: { saveKey: string }) {
  const status = useStatus(saveKey);
  const t = useT();
  return priority.indexOf(status) < 3
    ? <span className="size-2 shrink-0 rounded-full bg-destructive" title={t("Unsaved changes")} />
    : null;
}

export function SaveIndicator({ saveKey, onCopy }: { saveKey: string; onCopy: () => void }) {
  const t = useT();
  const status = useStatus(saveKey);
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const root = useWorkspace(s => s.rootPath);
  const problem = priority.indexOf(status) < 3;
  useEffect(() => {
    setVisible(status === "saved");
    const timer = setTimeout(() => setVisible(status === "saving"), status === "saving" ? 400 : 1800);
    return () => clearTimeout(timer);
  }, [status]);
  const body = saveQueue.details(saveKey);
  const title = saveQueue.details(saveKey + ":title");
  const time = Math.max(body.savedAt ?? 0, title.savedAt ?? 0);
  const label = status === "conflict" ? t("Unsaved changes") : status === "retrying"
    ? t("Retrying save…") : status === "error" ? t("Save failed") :
    status === "saving" ? t("Saving…") : status === "dirty" ? t("Editing…") : t("Saved");
  if (!open && !problem && !time && !visible) return null;
  return (
    <>
      <button data-no-window-drag title={label} onClick={() => setOpen(true)}
        className="pointer-events-auto flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-brand">
        <span className={problem ? "size-2 rounded-full bg-destructive" : "size-1.5 rounded-full bg-muted-foreground/60"} />
        <span className={problem ? "text-destructive" : visible
          ? "max-w-36 overflow-hidden whitespace-nowrap opacity-100"
          : "max-w-0 overflow-hidden whitespace-nowrap opacity-0 motion-safe:transition-all motion-safe:duration-300"}><span className="pl-1.5">{label}</span></span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>{label}</DialogTitle>
          <div className="my-4 space-y-2 break-all text-sm text-muted-foreground selectable">
            <p>{root}</p>
            {!!time && <p>{t("Saved")} · {new Date(time).toLocaleString()}</p>}
            {problem && <p className="text-destructive">{body.reason ?? title.reason}</p>}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>{t("Close")}</Button>
            {problem && !!body.draft && <Button size="sm" onClick={() => { setOpen(false); onCopy(); }}>{t("Save as new note")}</Button>}
            {problem && status !== "conflict" && <Button size="sm" variant="accent" onClick={() => {
              void saveQueue.flush(saveKey + ":title");
              void saveQueue.flush(saveKey);
            }}>{t("Retry")}</Button>}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
