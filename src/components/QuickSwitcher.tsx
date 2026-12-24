import { moveSelection } from "@/lib/list-navigation";
import { isImeKey } from "@/lib/use-ime-safe-input";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, FileText } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useWorkspace } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { rankQuick } from "@/lib/quick-switcher";
import { cn } from "@/lib/utils";
import { t, useT } from "@/i18n";

/**
 * ⌘P quick switcher.
 *
 * Deliberately local: it only reads the tree the sidebar already holds, so it
 * opens and filters without touching the disk. ⌘K stays the full-text search
 * that goes through the backend.
 */
export function QuickSwitcher() {
  useT();
  const quickOpen = useUi((s) => s.quickOpen);
  const setQuickOpen = useUi((s) => s.setQuickOpen);
  const docPick = useUi((s) => s.docPick);
  const cancelDocPick = useUi((s) => s.cancelDocPick);
  const picking = docPick !== null;
  const open = quickOpen || picking;

  const close = () => {
    if (picking) cancelDocPick();
    else setQuickOpen(false);
  };
  const nodes = useWorkspace((s) => s.nodes);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    // the dialog mounts its content on open; focus after the portal exists
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  const recent = useWorkspace(s => s.memory.recent);
  const rows = useMemo(() => rankQuick(nodes, query, 24, recent), [nodes, query, recent]);

  useEffect(() => {
    setActive((index) => Math.min(index, Math.max(rows.length - 1, 0)));
  }, [rows.length]);

  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    item?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (id: string) => {
    if (docPick) {
      docPick(id);
      cancelDocPick();
      return;
    }
    useWorkspace.getState().reveal(id);
    setQuickOpen(false);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(i => moveSelection(i, 1, rows.length));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(i => moveSelection(i, -1, rows.length));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[active];
      if (row) pick(row.id);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent align="top" className="w-[min(620px,calc(100vw-32px))] overflow-hidden p-0">
        <DialogTitle className="sr-only">
          {picking ? t("Choose a note") : t("Quick switcher")}
        </DialogTitle>

        <div className="flex items-center gap-2 border-b border-border/70 px-3.5">
          <FileText className="size-4.5 shrink-0 text-brand" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder={picking ? t("Choose a note") : t("Jump to a note")}
            spellCheck={false}
            className="h-11 min-w-0 flex-1 selectable bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/80"
          />
          <kbd className="hidden shrink-0 sm:block">esc</kbd>
        </div>

        <div ref={listRef} className="scroller scroll-pane max-h-[55vh] overflow-y-auto p-1.5">
          {rows.length === 0 && (
            <div className="px-3 py-8 text-center text-[12.5px] text-muted-foreground/70">
              {query.trim() ? t("No matches") : t("No notes yet")}
            </div>
          )}

          {!query.trim() && rows.length > 0 && (
            <div className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/70">
              {recent?.length ? t("Recently opened") : t("Recently edited")}
            </div>
          )}

          {rows.map((row, index) => (
            <button
              key={row.id}
              data-index={index}
              onMouseMove={() => setActive(index)}
              onClick={() => pick(row.id)}
              className={cn(
                "flex w-full cursor-default items-center gap-2.5 rounded-md px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/60",
                index === active ? "bg-brand-soft text-foreground" : "text-foreground/85",
              )}
            >
              <FileText
                className="size-4 shrink-0 text-muted-foreground/80"
                strokeWidth={1.8}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{row.title}</span>
                {row.crumb && (
                  <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground/90">
                    {row.crumb}
                  </span>
                )}
              </span>
              {index === active && <ArrowRight className="size-4 shrink-0 text-brand" />}
            </button>
          ))}
        </div>
        <div className="border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
          ↑↓ {t("Select")}　↵ {t("Open")}　esc {t("Close")}
        </div>
      </DialogContent>
    </Dialog>
  );
}
