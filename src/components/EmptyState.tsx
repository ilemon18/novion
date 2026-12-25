import { useState } from "react";
import { FileText, Folder, Plus, Search, Zap } from "lucide-react";
import { isTrashed, useWorkspace } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { canHostChildren, parentForNewNode } from "@/lib/tree-targets";
import { shortcutHint } from "@/lib/keybindings";
import { importMarkdownFolder } from "@/lib/import-actions";
import { isRemoteSession } from "@/lib/tauri";
import { useT } from "@/i18n";

export function RecentNotes({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const nodes = useWorkspace(s => s.nodes);
  const recent = useWorkspace(s => s.memory.recent);
  const ids = recent?.filter(id => nodes[id]?.kind === "doc" && !isTrashed(nodes, id)).slice(0, compact ? 4 : 6);
  if (!ids?.length) return null;
  return (
    <details open={!compact} className={compact ? "mx-2 mb-1 max-h-[23vh] shrink-0 overflow-y-auto" : "mt-5 border-t border-border/70 pt-3"}>
      <summary className="cursor-pointer rounded px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent">{t("Recently opened")}</summary>
      {ids.map(id => (
        <button key={id} onClick={() => useWorkspace.getState().reveal(id)}
          className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-accent focus-visible:ring-2 focus-visible:ring-brand">
          <FileText className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{nodes[id].name || t("Untitled")}</span>
          {!compact && <span className="ml-auto max-w-[40%] truncate text-xs text-muted-foreground">{nodes[nodes[id].parentId ?? ""]?.name}</span>}
        </button>
      ))}
    </details>
  );
}

export function EmptyState() {
  const t = useT();
  const [guide, showGuide] = useState(false);
  const nodes = useWorkspace(s => s.nodes);
  const selected = useWorkspace(s => s.selectedId);
  const folder = canHostChildren(nodes, selected) ? nodes[selected] : null;
  const children = useWorkspace(s => folder ? s.children[folder.id] : undefined) ?? [];
  const docs = children.filter(id => nodes[id]?.kind === "doc").length;
  const hasDocs = Object.values(nodes).some(n => n.kind === "doc" && !isTrashed(nodes, n.id));
  const actions = [
    { id: "doc.new", icon: Plus, label: t("New document"), run: () => void useWorkspace.getState().createDoc(parentForNewNode(nodes, selected)) },
    { id: "quick.open", icon: Zap, label: t("Quick switcher"), run: () => useUi.getState().setQuickOpen(true) },
    { id: "search.open", icon: Search, label: t("Search notes"), run: () => useUi.getState().setSearchOpen(true) },
  ];
  return (
    <div className="scroller flex h-full min-w-0 flex-1 overflow-y-auto px-5 py-12">
      <section className="m-auto w-full min-w-0 max-w-sm">
        {folder ? <Folder className="mb-4 size-10 rounded-xl bg-brand-soft p-2 text-brand" /> : (
          <svg viewBox="0 0 72 64" className="mb-5 w-16 text-brand" aria-hidden="true">
            <rect x="7" y="12" width="38" height="46" rx="6" transform="rotate(-12 26 35)" fill="currentColor" opacity=".18" />
            <path d="M24 8h22l12 12v32a5 5 0 0 1-5 5H24a5 5 0 0 1-5-5V13a5 5 0 0 1 5-5Z" className="fill-background" stroke="currentColor" strokeWidth="2" />
            <path d="M46 8v12h12M29 43V27l15 16V27" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
            <path d="M61 1q1 9 10 10-9 1-10 10-1-9-10-10 9-1 10-10" fill="currentColor" />
          </svg>
        )}
        <h1 className="mb-2 break-words text-2xl font-semibold tracking-tight">{folder?.name || (hasDocs ? t("Welcome back to Novion") : t("No notes yet"))}</h1>
        {!folder && hasDocs && <p className="text-sm text-muted-foreground">{t("Start a new idea or pick up where you left off.")}</p>}
        {folder && <p className="text-sm text-muted-foreground">{t("{folders} folders · {docs} notes", { folders: children.length - docs, docs })}</p>}
        <div className="mt-6 space-y-1.5">
          {actions.slice(0, hasDocs ? 3 : 1).map(action => (
            <button key={action.id} onClick={action.run}
              className="flex h-10 w-full items-center gap-3 rounded-lg px-3 text-[13px] font-medium first:bg-brand-soft first:text-foreground hover:bg-accent first:hover:bg-brand/15">
              <action.icon className="size-4" />{action.label}
              <kbd className="ml-auto text-xs">{shortcutHint(action.id)}</kbd>
            </button>
          ))}
        </div>
        {!hasDocs && <div className="mt-3 space-y-3 px-3 text-[13px] text-muted-foreground">
          {!isRemoteSession() && <button className="block hover:text-brand" onClick={() => void importMarkdownFolder()}>{t("Import a Markdown folder…")}</button>}
          <button aria-expanded={guide} onClick={() => showGuide(!guide)} className="hover:text-brand">{t("Getting started")}</button>
          {guide && <p className="rounded-lg bg-muted p-3 leading-relaxed">{t("Create a note, then type / to insert a block. Changes save automatically.")}</p>}
        </div>}
        {!folder && <RecentNotes />}
      </section>
    </div>
  );
}
