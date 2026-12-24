import { moveSelection } from "@/lib/list-navigation";
import { isImeKey } from "@/lib/use-ime-safe-input";
import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  COMMAND_GROUPS,
  COMMAND_GROUP_LABELS,
  availableCommands,
  filterCommands,
  type Command,
} from "@/lib/commands";
import { shortcutHint } from "@/lib/keybindings";
import { formatShortcut } from "@/lib/platform";
import { useT } from "@/i18n";
import { useUi } from "@/store/ui";

/**
 * ⌘⇧P action palette.
 *
 * Commands are rebuilt every time the dialog opens (and on each keystroke of the
 * query) because `available()` depends on the current selection; that is a few
 * dozen cheap store reads, far below anything worth memoising across renders.
 */
// The palette unmounts on close. Keep only command IDs for this application session.
let recentIds: string[] = [];

export function CommandPalette() {
  const t = useT();
  const locale = useUi((s) => s.locale);
  const open = useUi((s) => s.commandOpen);
  const setOpen = useUi((s) => s.setCommandOpen);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    if (!open) return [];
    return filterCommands(availableCommands(), query);
    // the locale is read through `t()` inside `filterCommands`, so re-run the
    // filter when it changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, locale]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const latest = recentIds.flatMap(id => matches.filter(item => item.id === id));
  const grouped = query.trim()
    ? [{ label: "", commands: matches }]
    : [{ label: t("Recently used"), commands: latest }, ...COMMAND_GROUPS.map(group => ({
        label: t(COMMAND_GROUP_LABELS[group]),
        commands: matches.filter(item => item.group === group && !latest.includes(item)),
      }))].filter(section => section.commands.length);
  const items = grouped.flatMap(section => section.commands);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    recentIds = [command.id, ...recentIds.filter(id => id !== command.id)].slice(0, 4);
    setOpen(false);
    // let the dialog finish closing before a command opens another dialog
    requestAnimationFrame(() => command.run());
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        align="top"
        className="w-[min(560px,calc(100vw-32px))] overflow-hidden p-0"
        onKeyDown={(event) => {
          if (isImeKey(event.nativeEvent) || event.target !== inputRef.current) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActive(i => moveSelection(i, 1, items.length));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive(i => moveSelection(i, -1, items.length));
          } else if (event.key === "Enter") {
            event.preventDefault();
            run(items[active]);
          }
        }}
      >
        <DialogTitle className="sr-only">{t("Command palette")}</DialogTitle>

        <div className="flex items-center gap-2 border-b border-border/70 px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            placeholder={t("Search for a command…")}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-muted-foreground/80"
          />
        </div>

        <div ref={listRef} className="max-h-[min(420px,60vh)] overflow-y-auto p-1.5">
          {items.length === 0 && (
            <div className="px-3 py-8 text-center text-[12.5px] text-muted-foreground">
              {t("No matching commands")}
            </div>
          )}
          {grouped.map(({ label, commands }) => (
            <div key={label} className="mb-1 last:mb-0">
              {label && <div className="px-2 pb-1 pt-1.5 text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/80">
                {label}
              </div>}
              {commands.map((command) => {
                const index = items.indexOf(command);
                const Icon = command.icon;
                // the registry owns the real shortcut; the command's own hint
                // is only the fallback for entries without a keybinding
                const hint =
                  shortcutHint(command.id) ??
                  (command.hint ? formatShortcut(command.hint) : undefined);
                return (
                  <button
                    key={command.id}
                    type="button"
                    data-index={index}
                    onMouseMove={() => setActive(index)}
                    onClick={() => run(command)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-75",
                      index === active
                        ? "bg-brand-soft text-foreground"
                        : "text-foreground",
                    )}
                  >
                    <Icon
                      className="size-4 shrink-0 text-muted-foreground"
                      strokeWidth={1.8}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] leading-tight">
                        {t(command.title)}
                      </span>
                      {command.detail && (
                        <span className="block truncate text-[11px] leading-tight text-muted-foreground">
                          {t(command.detail)}
                        </span>
                      )}
                    </span>
                    {hint && <kbd className="shrink-0 text-[10px]">{hint}</kbd>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
          ↑↓ {t("Select")}　↵ {t("Open")}　esc {t("Close")}
        </div>
      </DialogContent>
    </Dialog>
  );
}
