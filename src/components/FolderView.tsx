import { useEffect, useRef, useState } from "react";
import { FileText, Folder, FolderPlus, LayoutGrid, List, Plus } from "lucide-react";
import { useT } from "@/i18n";
import { api, type TreeNode } from "@/lib/tauri";
import { docText } from "@/lib/doc-text";
import { useWorkspace } from "@/store/workspace";

function Summary({ id, date }: { id: string; date: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState<{ text: string; date: number }>();
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void api.readDoc(id).then(doc => {
        if (live) setPreview({ text: docText(doc.content).trim().slice(0, 180), date: doc.updatedAt });
      }).catch(() => undefined);
    });
    observer.observe(ref.current!);
    return () => { live = false; observer.disconnect(); };
  }, [id]);
  return <span ref={ref} className="block text-muted-foreground">
    <span className="line-clamp-2 text-xs leading-5">{preview?.text}</span>
    <span className="text-[11px]">{new Date(Math.max(date, preview?.date ?? 0)).toLocaleDateString()}</span>
  </span>;
}

export function FolderView({ folder }: { folder: TreeNode }) {
  const t = useT();
  const nodes = useWorkspace(s => s.nodes);
  const children = useWorkspace(s => s.children);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("tree");
  const [grid, setGrid] = useState(() => localStorage.getItem("novion:folder-grid") === "1");
  const ids = children[folder.id] ?? [];
  const [dates, setDates] = useState<Record<string, number>>({});
  // Body writes update the file without rewriting workspace.json. Bound the
  // number of concurrent stamp requests, especially over a shared workspace.
  const orderKey = JSON.stringify(ids);
  useEffect(() => {
    if (sort !== "date") return;
    let live = true;
    const pending = [...ids];
    const result: Record<string, number> = {};
    async function worker() {
      while (live && pending.length) {
        const id = pending.pop()!;
        if (useWorkspace.getState().nodes[id]?.kind !== "doc") continue;
        try {
          const stamp = await api.docStamp(id);
          if (stamp.exists) result[id] = stamp.mtimeMs;
        } catch { /* fall back to the tree timestamp */ }
      }
    }
    void Promise.all(Array.from({ length: 4 }, worker)).then(() => { if (live) setDates(result); });
    return () => { live = false; };
  }, [sort, orderKey]);
  const dateOf = (node: TreeNode) => Math.max(node.updatedAt, dates[node.id] ?? 0);
  const docs = ids.filter(id => nodes[id].kind === "doc").length;
  const items = ids.map(id => nodes[id]).filter(n => (n.name || t("Untitled")).toLowerCase().includes(query.trim().toLowerCase()));
  if (sort === "name") items.sort((a,b) => a.name.localeCompare(b.name));
  if (sort === "date") items.sort((a,b) => dateOf(b) - dateOf(a));
  return <div className="scroller h-full min-w-0 flex-1 overflow-auto px-6 py-14">
    <section className="mx-auto max-w-4xl">
      <div className="flex flex-wrap items-center gap-3">
        <Folder className="size-7 text-brand" />
        <h1 className="min-w-0 flex-1 break-words text-2xl font-semibold">{folder.name}</h1>
        <button title={t("New folder")} aria-label={t("New folder")} className="rounded-md p-2 hover:bg-accent"
          onClick={() => void useWorkspace.getState().createFolder(folder.id)}><FolderPlus className="size-4" /></button>
        <button className="flex items-center gap-1 rounded-lg bg-brand-soft px-3 py-2 text-sm hover:bg-brand/15"
          onClick={() => void useWorkspace.getState().createDoc(folder.id)}><Plus className="size-4" />{t("New document")}</button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t("{folders} folders · {docs} notes", { folders: ids.length - docs, docs })}</p>
      <div className="my-5 flex flex-wrap items-center gap-2 border-b pb-2 text-xs">
        <input className="min-w-24 flex-1 rounded-lg bg-muted px-3 py-2" placeholder={t("Filter by name")} value={query} onChange={e => setQuery(e.target.value)} />
        <select className="bg-background" value={sort} aria-label={t("Sort by")} onChange={e => setSort(e.target.value)}>
          <option value="tree">{t("Sidebar order")}</option><option value="name">{t("Name")}</option><option value="date">{t("Recently edited")}</option>
        </select>
        <button className="rounded p-2 hover:bg-accent" aria-label={t("Card view")} aria-pressed={grid}
          onClick={() => { localStorage.setItem("novion:folder-grid", grid ? "0" : "1"); setGrid(!grid); }}>
          {grid ? <List className="size-4" /> : <LayoutGrid className="size-4" />}
        </button>
      </div>
      {!items.length && <p className="py-10 text-center text-sm text-muted-foreground">{query ? t("No matches") : t("This folder is empty")}</p>}
      <div className={grid ? "grid grid-cols-[repeat(auto-fit,minmax(min(220px,100%),1fr))] gap-3" : "divide-y"}>
        {items.map(n => {
          const Icon = n.kind === "folder" ? Folder : FileText;
          return <button key={n.id} onClick={() => useWorkspace.getState().reveal(n.id)}
            className={"flex w-full min-w-0 items-start gap-3 p-3 text-left hover:bg-accent " + (grid ? "rounded-xl border" : "")}>
            <Icon className="mt-0.5 size-4 shrink-0 text-brand" />
            <span className="min-w-0 flex-1 space-y-1">
              <span className="block truncate text-sm font-medium">{n.name || t("Untitled")}</span>
              {n.kind === "doc" ? <Summary id={n.id} date={dateOf(n)} /> :
                <span className="block text-[11px] text-muted-foreground">{new Date(n.updatedAt).toLocaleDateString()}</span>}
            </span>
          </button>;
        })}
      </div>
    </section>
  </div>;
}
