import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, FileText, History } from "lucide-react";
import { useT } from "@/i18n";
import { shortcutHint } from "@/lib/keybindings";
import { canGo, canReopen, go, reopen, useNavigation } from "@/store/navigation";
import { isTrashed, useWorkspace } from "@/store/workspace";
import { Button } from "./ui/button";
import { FloatMenu, FloatMenuItem } from "./ui/float-menu";

export function HistoryButtons() {
  const t = useT();
  const trail = useNavigation();
  const nodes = useWorkspace(s => s.nodes);
  const selected = useWorkspace(s => s.selectedId);
  const [menu, setMenu] = useState<{ x: number; y: number; direction: "back" | "forward" } | null>(null);
  const timer = useRef<number>();
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const ids = menu ? [...new Set(trail[menu.direction])].filter(id =>
    id !== selected && nodes[id]?.kind === "doc" && !isTrashed(nodes, id)).slice(0, 12) : [];
  return (
    <div className="pointer-events-auto flex items-center" data-no-window-drag>
      {(["back", "forward"] as const).map(direction => {
        const Icon = direction === "back" ? ArrowLeft : ArrowRight;
        const label = direction === "back" ? t("Back") : t("Forward");
        return <Button key={direction} size="iconSm" disabled={!canGo(direction)}
          title={label + " " + shortcutHint("history." + direction)} aria-label={label}
          onPointerDown={event => {
            if (event.button !== 0) return;
            const { left, bottom } = event.currentTarget.getBoundingClientRect();
            timer.current = window.setTimeout(() => setMenu({ x: left, y: bottom, direction }), 450);
          }}
          onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
          onContextMenu={event => {
            event.preventDefault();
            cancel();
            setMenu({ x: event.clientX, y: event.clientY, direction });
          }}
          onClick={() => { if (!menu) go(direction); }}><Icon className="size-4" /></Button>;
      })}
      <FloatMenu open={!!menu} x={menu?.x ?? 0} y={menu?.y ?? 0} onClose={() => setMenu(null)}
        label={t("Recently opened")} className="max-h-[60vh] max-w-72 overflow-auto">
        {ids.map(id => <FloatMenuItem key={id} icon={FileText} onSelect={() => {
          if (menu) go(menu.direction, id);
          setMenu(null);
        }}><span className="truncate">{nodes[id].name || t("Untitled")}</span></FloatMenuItem>)}
        {canReopen() && <FloatMenuItem icon={History} onSelect={() => {
          setMenu(null);
          reopen();
        }}>{t("Reopen closed tab")}</FloatMenuItem>}
      </FloatMenu>
    </div>
  );
}
