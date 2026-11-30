import { ArrowRight, Layers2, Pin, PinOff, SquareX, X } from "lucide-react";
import { FloatMenu, FloatMenuItem, FloatMenuSeparator } from "@/components/ui/float-menu";
import {
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
} from "@/lib/tab-actions";
import { useTabs } from "@/store/tabs";
import { useT } from "@/i18n";

export interface TabMenuRequest {
  id: string;
  x: number;
  y: number;
}

export function TabContextMenu({
  menu,
  onClose,
}: {
  menu: TabMenuRequest | null;
  onClose: () => void;
}) {
  const t = useT();
  const ids = useTabs((s) => s.ids);
  const pinned = useTabs((s) => s.pinned);
  const id = menu?.id ?? "";
  const index = ids.indexOf(id);
  const isPinned = pinned.includes(id);
  const hasCloseableOthers = ids.some((tabId) => tabId !== id && !pinned.includes(tabId));
  const hasCloseableRight =
    index >= 0 && ids.slice(index + 1).some((tabId) => !pinned.includes(tabId));
  const hasCloseable = ids.some((tabId) => !pinned.includes(tabId));

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <FloatMenu
      open={!!menu}
      x={menu?.x ?? 0}
      y={menu?.y ?? 0}
      onClose={onClose}
      label={t("Tab actions")}
      className="min-w-48"
    >
      <FloatMenuItem
        icon={isPinned ? PinOff : Pin}
        onSelect={run(() => useTabs.getState().togglePin(id))}
      >
        {isPinned ? t("Unpin tab") : t("Pin tab")}
      </FloatMenuItem>
      <FloatMenuItem icon={X} onSelect={run(() => closeTab(id))}>
        {t("Close tab")}
      </FloatMenuItem>
      {hasCloseableOthers && (
        <>
          <FloatMenuSeparator />
          <FloatMenuItem icon={Layers2} onSelect={run(() => closeOtherTabs(id))}>
            {t("Close other tabs")}
          </FloatMenuItem>
        </>
      )}
      {hasCloseableRight && (
        <FloatMenuItem icon={ArrowRight} onSelect={run(() => closeTabsToRight(id))}>
          {t("Close tabs to the right")}
        </FloatMenuItem>
      )}
      {hasCloseable && (
        <>
          <FloatMenuSeparator />
          <FloatMenuItem icon={SquareX} onSelect={run(closeAllTabs)}>
            {t("Close all tabs")}
          </FloatMenuItem>
        </>
      )}
    </FloatMenu>
  );
}
