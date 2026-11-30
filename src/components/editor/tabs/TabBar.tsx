import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkspace } from "@/store/workspace";
import { useTabs } from "@/store/tabs";
import { useUi } from "@/store/ui";
import { closeTab } from "@/lib/tab-actions";
import { useT } from "@/i18n";
import { isWindows } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { TabContextMenu, type TabMenuRequest } from "./TabContextMenu";
import { TabItem } from "./TabItem";

export function TabBar({ ids, activeId }: { ids: string[]; activeId: string | null }) {
  const t = useT();
  const pinned = useTabs((s) => s.pinned);
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const select = useWorkspace((s) => s.select);
  const [menu, setMenu] = useState<TabMenuRequest | null>(null);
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

  // The collapsed rail leaves the macOS traffic lights plus the expand button
  // in this top strip; tabs start after both.
  const leading = isWindows
    ? sidebarOpen
      ? "pl-2"
      : "pl-11"
    : sidebarOpen
      ? "pl-2"
      : "pl-[116px]";

  return (
    <div
      data-tauri-drag-region
      className={cn(
        "relative z-30 flex h-9 shrink-0 items-stretch border-b border-border/70 bg-background",
        leading,
      )}
    >
      <div
        ref={scrollRef}
        role="tablist"
        aria-label={t("Document tabs")}
        data-no-window-drag
        className="scroller scroll-pane auto-hide-scrollbar pointer-events-auto flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-1"
      >
        {ids.map((id) => (
          <TabItem
            key={id}
            id={id}
            active={id === activeId}
            pinned={pinned.includes(id)}
            onSelect={select}
            onClose={closeTab}
            onContextMenu={openMenu}
          />
        ))}
      </div>
      <TabContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>
  );
}
