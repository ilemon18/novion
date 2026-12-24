import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import { documentKey, saveQueue } from "@/lib/save-scheduler";
import { errorMessage } from "@/lib/tauri";
import { useWorkspace } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { serializeContent, relativizeContent } from "./editor/doc-content";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";

/** Includes evicted tabs and drafts whose original node disappeared. */
export function UnsavedDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const root = useWorkspace(s => s.rootPath);
  const nodes = useWorkspace(s => s.nodes);
  const [ids, setIds] = useState(() => saveQueue.pendingDocuments(root));
  const notify = useUi(s => s.notify);
  const [confirm, setConfirm] = useState("");
  useEffect(() => {
    const refresh = () => setIds(saveQueue.pendingDocuments(root));
    const off = saveQueue.subscribe(refresh);
    refresh();
    return () => { off(); };
  }, [root]);
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="w-[min(500px,94vw)]">
        <DialogTitle>{ids.length ? t("Unsaved changes") : t("Saved")}</DialogTitle>
        {ids.map(id => {
          const key = documentKey(root, id);
          const body = saveQueue.details(key);
          const title = saveQueue.details(key + ":title");
          const name = String(title.draft ?? nodes[id]?.name ?? id);
          const saving = [key, key + ":title"].some(k => saveQueue.status(k) === "saving");
          const copy = async () => {
            try {
              const content = body.draft && relativizeContent(serializeContent(body.draft), root);
              await navigator.clipboard.writeText(content ? JSON.stringify({ title: name, content }) : name);
              notify(t("Copied"), { tone: "success" });
            } catch (err) {
              notify(errorMessage(err), { tone: "error" });
            }
          };
          return (
            <div key={id} className="mt-3 rounded-lg border border-border p-3">
              <div className="truncate text-sm font-medium">{name || t("Untitled")}</div>
              <p className="my-2 break-words text-xs text-muted-foreground">{body.reason ?? title.reason}</p>
              <div className="flex flex-wrap gap-2">
                {nodes[id] && <Button size="sm" variant="outline" onClick={() => {
                  useWorkspace.getState().reveal(id);
                  onClose();
                }}>{t("Open")}</Button>}
                <Button size="sm" onClick={() => void copy()}>{t("Copy draft")}</Button>
                <Button size="sm" disabled={saving} variant={confirm === id ? "destructive" : "ghost"} onClick={() => {
                  if (confirm !== id) { setConfirm(id); return; }
                  saveQueue.cancel(key);
                  saveQueue.cancel(key + ":title");
                  useWorkspace.getState().closeDoc(id);
                  setConfirm("");
                }}>{confirm === id ? t("Discard unsaved changes?") : t("Discard")}</Button>
              </div>
            </div>
          );
        })}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onClose}>{t("Close")}</Button>
          {!!ids.length && <Button variant="default" onClick={() => {
            void saveQueue.flushAll().then(onClose).catch(err => notify(errorMessage(err), { tone: "error" }));
          }}>{t("Retry")}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
