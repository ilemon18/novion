import { Columns2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { useWorkspace } from "@/store/workspace";
import { useTabs } from "@/store/tabs";
import { useUi } from "@/store/ui";
import { closeTab } from "@/lib/tab-actions";
import { parentForNewNode } from "@/lib/tree-targets";
import { useT } from "@/i18n";
import { isMac, isWindows } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { TabContextMenu, type TabMenuRequest } from "./TabContextMenu";
import { TabItem } from "./TabItem";

/** Which side of a tab the dragged one would land on. */
interface DropTarget {
  id: string;
  after: boolean;
}

export function TabBar({ ids, activeId, split, toggleSplit }: { split: boolean; toggleSplit: () => void; ids: string[]; activeId: string | null }) {
  const t = useT();
  const pinned = useTabs((s) => s.pinned);
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const select = useWorkspace((s) => s.select);
  const createDoc = useWorkspace((s) => s.createDoc);
  const [menu, setMenu] = useState<TabMenuRequest | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  // After a drag, WKWebView can still deliver the trailing click; swallow it so
  // the drop does not also switch documents.
  const skipSelect = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const order = ids.join("\u0000");
  const openMenu = useCallback((tabId: string, x: number, y: number) => {
    setMenu({ id: tabId, x, y });
  }, []);

  // Bring the active tab back into view when it changes, without scrolling the
  // page or the sidebar.
  useEffect(() => {
    const el = scrollRef.current?.querySelector<HTMLElement>('[data-active-tab="true"]');
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, order]);

  // The scrollbar is hidden, so a plain mouse wheel (vertical delta) over the
  // strip should still reach the tabs. React's root wheel listener is passive,
  // hence the native non-passive listener.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return; // leave pinch-zoom alone
      if (el.scrollWidth <= el.clientWidth) return; // nothing to scroll
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return; // horizontal gesture: native
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      el.scrollLeft += event.deltaY * unit;
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const shouldSkipSelect = useCallback((id: string) => {
    if (skipSelect.current !== id) return false;
    skipSelect.current = null;
    return true;
  }, []);

  const onDragStart = useCallback((id: string) => {
    skipSelect.current = null;
    setDraggingId(id);
    setDropTarget(null);
    setMenu(null);
    document.body.style.cursor = "grabbing";
  }, []);

  const onDragOver = useCallback(
    (id: string, event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      if (!draggingId || draggingId === id) {
        setDropTarget((prev) => (prev === null ? prev : null));
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const after = event.clientX > rect.left + rect.width / 2;
      setDropTarget((prev) =>
        prev && prev.id === id && prev.after === after ? prev : { id, after },
      );
    },
    [draggingId],
  );

  const onDragLeave = useCallback((id: string, event: DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropTarget((prev) => (prev?.id === id ? null : prev));
  }, []);

  const onDragEnd = useCallback((id: string) => {
    if (draggingId === id) skipSelect.current = id;
    setDraggingId(null);
    setDropTarget(null);
    document.body.style.cursor = "";
  }, [draggingId]);

  const onDrop = useCallback(() => {
    const moving = draggingId;
    const target = dropTarget;
    setDropTarget(null);
    if (!moving || !target) return;
    const { ids: current, move } = useTabs.getState();
    const targetIndex = current.indexOf(target.id);
    if (targetIndex < 0) return;
    move(moving, targetIndex + (target.after ? 1 : 0));
    // `moveTab` takes the slot in the current array; the drop indicator sits
    // exactly there, so no extra ±1 is needed.
  }, [draggingId, dropTarget]);

  // Double-clicking the strip beside the tabs creates a blank document in the
  // active document's folder and inserts its tab immediately after the active
  // one. Without an active document both fall back to root / append.
  const lastCreate = useRef(0);
  const onBlankDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest('[role="tab"]')) return;
      const now = Date.now();
      if (now - lastCreate.current < 400) return;
      lastCreate.current = now;
      event.preventDefault();

      const { nodes } = useWorkspace.getState();
      const anchor = activeId && nodes[activeId]?.kind === "doc" ? activeId : null;
      void createDoc(parentForNewNode(nodes, anchor), anchor);
    },
    [activeId, createDoc],
  );

  // Tauri's native drag region interprets a macOS title-bar double-click as a
  // window zoom. Keep the second click away from its document-level listener so
  // the blank strip still creates a document tab instead.
  const keepBlankDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!isMac || event.detail < 2) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[role="tab"]')) return;
    event.stopPropagation();
  }, []);

  // The collapsed rail leaves the macOS traffic lights plus the expand button
  // in this top strip; tabs start after both.
  const leading = isWindows
    ? sidebarOpen
      ? "pl-2"
      : "pl-11"
    : sidebarOpen
      ? "pl-2"
      : "pl-[116px]";

  // The macOS overlay title bar makes the whole strip a native drag region.
  // Tauri 2.13's "deep" mode starts the drag from blank descendants, while
  // `role="tab"` is treated as interactive so TabItem keeps its own reorder
  // drag. window-drag.ts skips every descendant of a drag region, so the blank
  // strip never falls back to the laggy JS setPosition loop.
  return (
    <div
      data-tauri-drag-region={isMac ? "deep" : undefined}
      className={cn(
        "relative z-30 flex h-[var(--titlebar-height)] shrink-0 items-stretch bg-sidebar pt-[var(--titlebar-inset)] pr-[var(--agent-space,0px)]",
        leading,
      )}
    >
      <div
        ref={scrollRef}
        role="tablist"
        aria-label={t("Document tabs")}
        onMouseDown={keepBlankDoubleClick}
        onMouseUp={keepBlankDoubleClick}
        onDoubleClick={onBlankDoubleClick}
        className="hide-scrollbar pointer-events-auto flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain pr-1"
      >
        {ids.map((id) => (
          <TabItem
            key={id}
            id={id}
            active={id === activeId}
            pinned={pinned.includes(id)}
            dragging={draggingId === id}
            dropBefore={dropTarget?.id === id && !dropTarget.after}
            dropAfter={dropTarget?.id === id && dropTarget.after}
            onSelect={select}
            onClose={closeTab}
            onContextMenu={openMenu}
            shouldSkipSelect={shouldSkipSelect}
            onDragStart={onDragStart}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDragEnd={onDragEnd}
            onDrop={onDrop}
          />
        ))}
      </div>
      {activeId && ids.length > 1 && <button type="button" aria-pressed={split}
        title={split ? t("Close split") : t("Split editor")}
        aria-label={split ? t("Close split") : t("Split editor")}
        className="mx-1 grid size-8 shrink-0 place-items-center self-center rounded hover:bg-accent aria-pressed:text-brand"
        onClick={toggleSplit}><Columns2 className="size-4" /></button>}
      <TabContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>
  );
}
