import { SaveWarning } from "../SaveIndicator";
import { documentKey } from "@/lib/save-scheduler";
import { memo, type DragEvent, type MouseEvent } from "react";
import { FileText, Pin, X } from "lucide-react";
import { useWorkspace } from "@/store/workspace";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { TruncatedLabel } from "@/components/sidebar/TruncatedLabel";

interface Props {
  id: string;
  active: boolean;
  pinned: boolean;
  dragging: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onContextMenu: (id: string, x: number, y: number) => void;
  /** Returns true once after a drag, when the trailing click must be ignored. */
  shouldSkipSelect: (id: string) => boolean;
  onDragStart: (id: string) => void;
  onDragOver: (id: string, event: DragEvent<HTMLElement>) => void;
  onDragLeave: (id: string, event: DragEvent<HTMLElement>) => void;
  onDragEnd: (id: string) => void;
  onDrop: () => void;
}

function TabItemImpl({
  id,
  active,
  pinned,
  dragging,
  dropBefore,
  dropAfter,
  onSelect,
  onClose,
  onContextMenu,
  shouldSkipSelect,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDragEnd,
  onDrop,
}: Props) {
  const t = useT();
  // A tab only re-renders when its own node object changes (rename / move) or
  // when it becomes active; editor typing never touches this component.
  const node = useWorkspace((s) => s.nodes[id]);
  const root = useWorkspace((s) => s.rootPath);
  const name = node?.name ?? "";

  const context = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onContextMenu(id, event.clientX, event.clientY);
  };

  return (
    <div
      id={`tab-${id}`}
      role="tab"
      aria-selected={active}
      aria-controls={`doc-panel-${id}`}
      aria-grabbed={dragging || undefined}
      data-active-tab={active ? "true" : undefined}
      data-no-window-drag
      tabIndex={active ? 0 : -1}
      draggable
      onClick={() => {
        if (shouldSkipSelect(id)) return;
        onSelect(id);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(id);
        }
      }}
      onContextMenu={context}
      onAuxClick={(event) => {
        // Middle click closes an unpinned tab, matching browser conventions.
        if (event.button === 1 && !pinned) {
          event.preventDefault();
          onClose(id);
        }
      }}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        onDragStart(id);
      }}
      onDragOver={(event) => onDragOver(id, event)}
      onDragLeave={(event) => onDragLeave(id, event)}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onDrop();
      }}
      onDragEnd={() => onDragEnd(id)}
      className={cn(
        "group relative flex h-8 min-w-[124px] max-w-[200px] flex-none cursor-grab select-none items-center gap-1.5 rounded-md border px-2 text-[12.5px] outline-none transition-[color,background-color,border-color,opacity] duration-100 active:cursor-grabbing",
        active
          ? "border-transparent bg-background font-medium text-foreground shadow-sm"
          : "border-transparent text-muted-foreground hover:bg-sidebar-hover hover:text-foreground",
        "focus-visible:ring-2 focus-visible:ring-ring/35",
        dragging && "opacity-50",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-1 -left-px w-0.5 rounded-full bg-brand transition-opacity duration-100",
          dropBefore ? "opacity-100" : "opacity-0",
        )}
      />
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-1 -right-px w-0.5 rounded-full bg-brand transition-opacity duration-100",
          dropAfter ? "opacity-100" : "opacity-0",
        )}
      />
      <SaveWarning saveKey={documentKey(root, id)} />
      {pinned ? (
        <Pin className="size-3.5 shrink-0 rotate-45 text-brand" strokeWidth={2} />
      ) : (
        <FileText className="size-3.5 shrink-0 opacity-65" strokeWidth={1.8} />
      )}
      <TruncatedLabel
        text={name}
        fallback={<span className="text-muted-foreground/70">{t("Untitled")}</span>}
        className="flex-1 text-[12.5px]"
        side="bottom"
        showWhenUnclipped
        disabled={dragging}
      />
      {!pinned && (
        <button
          type="button"
          draggable={false}
          tabIndex={active ? 0 : -1}
          aria-label={t("Close tab")}
          title={t("Close tab")}
          onDragStart={(event) => {
            // The tab row is draggable; pressing X must never start a move.
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            onClose(id);
          }}
          className={cn(
            "-mr-0.5 flex size-[22px] shrink-0 items-center justify-center rounded text-muted-foreground outline-none transition-[color,background-color,opacity] duration-100 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
            active ? "opacity-85" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
          )}
        >
          <X className="size-3.5" />
        </button>
      )}
      {!active && <span aria-hidden className="absolute -right-[3px] h-3.5 w-px bg-border" />}
    </div>
  );
}

export const TabItem = memo(TabItemImpl);
