import { useState } from "react";
import { Folder } from "lucide-react";
import { useT } from "@/i18n";
import { useMoveTarget } from "@/lib/note-actions";
import { canHostChildren } from "@/lib/tree-targets";
import { ancestorFolders, hasAncestor, useWorkspace } from "@/store/workspace";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

export function MoveDialog() {
  const { id, root } = useMoveTarget();
  const valid = useWorkspace(s => !!id && s.rootPath === root && !!s.nodes[id]);
  return valid ? <Picker key={id} id={id} /> : null;
}

function Picker({ id }: { id: string }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const nodes = useWorkspace(s => s.nodes);
  const node = nodes[id];
  const close = () => useMoveTarget.setState({ id: "" });
  const folders = Object.values(nodes)
    .filter(n => canHostChildren(nodes, n.id) && !hasAncestor(nodes, n.id, id))
    .map(n => ({ id: n.id, path: [...ancestorFolders(nodes, n.id), n].map(f => f.name).join(" / ") }))
    .sort((a,b) => a.path.localeCompare(b.path));
  const options = [{ id: null, path: t("Workspace root") }, ...folders]
    .filter(f => f.id !== node.parentId && f.path.toLowerCase().includes(query.trim().toLowerCase()));
  return <Dialog open onOpenChange={close}>
    <DialogContent>
      <DialogTitle className="truncate">{t("Move to…")} · {node.name || t("Untitled")}</DialogTitle>
      <input autoFocus className="my-3 w-full rounded-lg border bg-background px-3 py-2 text-sm"
        placeholder={t("Search folders")} value={query} onChange={e => setQuery(e.target.value)} />
      <div className="max-h-[50vh] overflow-auto text-sm">
        {!options.length && <p className="p-3 text-muted-foreground">{t("No matches")}</p>}
        {options.map(f => <button key={f.id ?? ""} className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-accent focus:bg-accent"
          onClick={() => {
            const state = useWorkspace.getState();
            close();
            void state.move(id, f.id, state.children[f.id ?? ""]?.length ?? 0);
          }}>
          <Folder className="size-4 shrink-0 text-brand" /><span className="break-all">{f.path}</span>
        </button>)}
      </div>
      <button className="mt-3 text-sm text-muted-foreground" onClick={close}>{t("Cancel")}</button>
    </DialogContent>
  </Dialog>;
}
