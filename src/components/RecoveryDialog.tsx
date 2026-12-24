import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import { journal, type RecoveryDraft } from "@/lib/draft-journal";
import { docLines } from "@/lib/doc-text";
import { diffLines } from "@/lib/diff";
import { api, errorMessage, matchesWorkspaceRoute, type DocFile } from "@/lib/tauri";
import { withSavedWorkspace } from "@/lib/save-scheduler";
import { useWorkspace } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";

export function RecoveryDialog({ root }: { root: string }) {
  const t = useT();
  const notify = useUi(s => s.notify);
  const [drafts, setDrafts] = useState(() => journal?.recover(root) ?? []);
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [current, setCurrent] = useState<DocFile | null | undefined>();
  const draft = drafts[0];
  const node = useWorkspace(s => s.nodes[draft?.id]);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("novion:recover", show);
    return () => window.removeEventListener("novion:recover", show);
  }, []);
  useEffect(() => {
    if (!draft || !open) return;
    let live = true;
    setConfirm(false);
    setCurrent(undefined);
    void api.readDoc(draft.id).then(doc => {
      if (live) setCurrent(doc);
    }).catch(() => { if (live) setCurrent(null); });
    return () => { live = false; };
  }, [draft, open]);

  if (!draft || !open) return null;
  const title = draft.title ?? node?.name ?? current?.title ?? t("Untitled");
  const lines = diffLines(
    current ? [current.title, ...docLines(current.content)] : [],
    [title, ...docLines(draft.content ?? current?.content)],
  );
  const changes = lines.filter(line => line.kind !== "same");

  function remove(item: RecoveryDraft) {
    try {
      for (const key of item.keys) localStorage.removeItem(key);
    } catch (err) {
      notify(errorMessage(err), { tone: "error" });
      return;
    }
    setCurrent(undefined);
    setConfirm(false);
    setDrafts(items => items.filter(entry => entry !== item));
  }

  async function restore() {
    setBusy(true);
    try {
      await withSavedWorkspace(async () => {
        const ws = useWorkspace.getState();
        if (ws.rootPath !== root || !matchesWorkspaceRoute(root)) throw new Error(t("Unsaved changes"));
        const content = draft.content ?? current?.content ?? { type: "doc", content: [{ type: "paragraph" }] };
        const copy = await api.duplicateDoc(draft.id, title + " " + t("(local copy)"), content);
        ws.apply(copy.workspace);
        ws.reveal(copy.docId);
        remove(draft);
      });
    } catch (err) {
      notify(errorMessage(err), { tone: "error" });
    } finally { setBusy(false); }
  }

  return (
    <Dialog open onOpenChange={value => { if (!busy) setOpen(value); }}>
      <DialogContent className="w-[min(600px,94vw)]">
        <DialogTitle>{t("Recover drafts")} · {drafts.length}</DialogTitle>
        <h3 className="mt-4 truncate font-medium">{title}</h3>
        <p className="mb-3 text-xs text-muted-foreground">{new Date(draft.time).toLocaleString()} · {t("Compare with current")}</p>
        {current === null && <p className="mb-2 text-sm text-destructive">{t("Unable to read the original note")}</p>}
        <div className="scroller selectable max-h-[42vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border p-3 text-sm leading-relaxed">
          {current === undefined ? "…" : (changes.length ? changes : lines).slice(0, 200).map((line, i) => (
            <div key={i} className={line.kind === "del" ? "text-destructive line-through" : line.kind === "add" ? "bg-brand-soft text-brand" : ""}>
              {line.kind === "add" ? "+ " : line.kind === "del" ? "− " : ""}{line.text}
            </div>
          ))}
          {(changes.length || lines.length) > 200 && "…"}
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <Button disabled={busy} variant={confirm ? "destructive" : "ghost"} onClick={() => confirm ? remove(draft) : setConfirm(true)}>
            {confirm ? t("Discard unsaved changes?") : t("Discard")}
          </Button>
          <Button disabled={busy} onClick={() => setOpen(false)}>{t("Later")}</Button>
          <Button disabled={busy || current === undefined} variant="default" onClick={() => void restore()}>{t("Save as new note")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
