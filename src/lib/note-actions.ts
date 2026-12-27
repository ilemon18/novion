import { create } from "zustand";
import { t } from "@/i18n";
import { useWorkspace } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { api, errorMessage, matchesWorkspaceRoute } from "./tauri";
import { documentKey, saveQueue } from "./save-scheduler";

export const useMoveTarget = create<{ id: string; root: string }>(() => ({ id: "", root: "" }));

export function requestMove(id: string) {
  useMoveTarget.setState({ id, root: useWorkspace.getState().rootPath });
}

export async function duplicateNote(id: string) {
  const { rootPath, apply, reveal } = useWorkspace.getState();
  const current = () => rootPath === useWorkspace.getState().rootPath && matchesWorkspaceRoute(rootPath);
  try {
    const key = documentKey(rootPath, id);
    const keys = [key, key + ":title"];
    await Promise.all(keys.map(k => saveQueue.flush(k)));
    if (!current()) return;
    if (keys.some(k => !["idle", "saved"].includes(saveQueue.status(k)))) throw new Error(t("Unsaved changes"));
    const doc = await api.readDoc(id);
    if (!current()) return;
    const name = t("{name} copy", { name: doc.title || t("Untitled") });
    const res = await api.duplicateDoc(id, name, doc.content);
    if (!current()) return;
    apply(res.workspace);
    reveal(res.docId);
    useUi.getState().notify(t("Created “{name}”", { name }), { tone: "success" });
  } catch (err) {
    useUi.getState().notify(errorMessage(err), { tone: "error" });
  }
}

export async function copyNoteLink(id: string) {
  try {
    await navigator.clipboard.writeText("novion://doc/" + id);
    useUi.getState().notify(t("Copied"), { tone: "success" });
  } catch (err) {
    useUi.getState().notify(errorMessage(err), { tone: "error" });
  }
}
