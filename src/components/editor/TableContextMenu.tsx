import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/react";
import type { Transaction } from "@tiptap/pm/state";
import { CellSelection, isInTable, selectedRect } from "@tiptap/pm/tables";
import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Eraser,
  Maximize2,
  Trash2,
} from "lucide-react";
import { useT } from "@/i18n";
import { FloatMenu, FloatMenuItem, FloatMenuSeparator } from "@/components/ui/float-menu";
import {
  canDeleteColumns,
  canDeleteRows,
  deleteEmptyRows,
  emptyBodyRows,
} from "./table-commands";
import { HIGHLIGHT_COLORS } from "./bubble/colors";

interface MenuState {
  open: boolean;
  x: number;
  y: number;
}

/**
 * Right-click menu for table cells.
 *
 * A right-click inside a multi-cell selection keeps that selection, so
 * "Delete row(s)" acts on everything the user selected. A right-click outside
 * it moves the caret into the clicked cell first.
 */
export function TableContextMenu({ editor }: { editor: Editor }) {
  const t = useT();
  const [menu, setMenu] = useState<MenuState>({ open: false, x: 0, y: 0 });

  useEffect(() => {
    if (editor.isDestroyed) return;
    const dom = editor.view.dom;

    const onContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const cell = target?.closest("td, th");
      if (!cell) return;

      event.preventDefault();
      const pos = editor.view.posAtDOM(cell, 0);
      const { selection } = editor.state;
      const insideSelection =
        selection instanceof CellSelection &&
        selection.ranges.some((range) => pos >= range.$from.pos && pos <= range.$to.pos);

      if (insideSelection) {
        editor.view.focus();
      } else {
        editor.chain().focus().setTextSelection(pos).run();
      }
      setMenu({ open: true, x: event.clientX, y: event.clientY });
    };

    dom.addEventListener("contextmenu", onContextMenu);
    return () => dom.removeEventListener("contextmenu", onContextMenu);
  }, [editor]);

  const close = () => setMenu((current) => ({ ...current, open: false }));
  const dispatch = (tr: Transaction) => {
    editor.view.dispatch(tr);
  };
  const run = (action: () => void) => {
    action();
    close();
  };

  // Only inspect the table while the menu is open: the caret may be on a
  // node-selected table otherwise, where `selectedRect` has no cell to read.
  const state = editor.state;
  const inTable = menu.open && isInTable(state);
  const canDelete = inTable ? canDeleteRows(state) : false;
  const canDeleteCol = inTable ? canDeleteColumns(state) : false;
  const canDeleteEmpty = inTable
    ? emptyBodyRows(selectedRect(state).table).length > 0
    : false;
  const fitContent = inTable && !!editor.getAttributes("table").fitContent;

  return (
    <FloatMenu
      open={menu.open}
      x={menu.x}
      y={menu.y}
      onClose={close}
      label={t("Table actions")}
    >
      <FloatMenuItem
        icon={ArrowUpToLine}
        onSelect={() => run(() => editor.chain().focus().addRowBefore().run())}
      >
        {t("Insert row above")}
      </FloatMenuItem>
      <FloatMenuItem
        icon={ArrowDownToLine}
        onSelect={() => run(() => editor.chain().focus().addRowAfter().run())}
      >
        {t("Insert row below")}
      </FloatMenuItem>
      <FloatMenuItem
        icon={Trash2}
        disabled={!canDelete}
        onSelect={() => run(() => editor.chain().focus().deleteRow().run())}
      >
        {t("Delete row")}
      </FloatMenuItem>
      <FloatMenuSeparator />
      <FloatMenuItem
        icon={ArrowLeftToLine}
        onSelect={() => run(() => editor.chain().focus().addColumnBefore().run())}
      >
        {t("Insert column left")}
      </FloatMenuItem>
      <FloatMenuItem
        icon={ArrowRightToLine}
        onSelect={() => run(() => editor.chain().focus().addColumnAfter().run())}
      >
        {t("Insert column right")}
      </FloatMenuItem>
      <FloatMenuItem
        icon={Trash2}
        disabled={!canDeleteCol}
        onSelect={() => run(() => editor.chain().focus().deleteColumn().run())}
      >
        {t("Delete column")}
      </FloatMenuItem>
      <FloatMenuSeparator />
      <div className="px-2 pb-1 pt-1.5">
        <div className="mb-1 text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/70">
          {t("Cell background")}
        </div>
        <div className="flex items-center gap-1">
          {HIGHLIGHT_COLORS.filter((color) => color.value).map((color) => (
            <button
              key={color.label}
              type="button"
              title={t(color.label)}
              aria-label={t(color.label)}
              onClick={() =>
                run(() =>
                  editor
                    .chain()
                    .focus()
                    .setCellAttribute("backgroundColor", color.value)
                    .run(),
                )
              }
              className="size-5 rounded border border-black/10 transition-transform hover:scale-110"
              style={{ backgroundColor: color.value ?? undefined }}
            />
          ))}
          <button
            type="button"
            title={t("Clear")}
            aria-label={t("Clear")}
            onClick={() =>
              run(() =>
                editor.chain().focus().setCellAttribute("backgroundColor", null).run(),
              )
            }
            className="flex size-5 items-center justify-center rounded border border-border text-muted-foreground hover:bg-accent"
          >
            <Eraser className="size-3" />
          </button>
        </div>
      </div>
      <FloatMenuItem
        icon={Maximize2}
        onSelect={() =>
          run(() =>
            editor
              .chain()
              .focus()
              .updateAttributes("table", { fitContent: !fitContent })
              .run(),
          )
        }
      >
        {fitContent ? t("Stretch table to full width") : t("Fit table to content")}
      </FloatMenuItem>
      <FloatMenuSeparator />
      <FloatMenuItem
        icon={Eraser}
        disabled={!canDeleteEmpty}
        onSelect={() => run(() => deleteEmptyRows(editor.state, dispatch))}
      >
        {t("Delete empty rows")}
      </FloatMenuItem>
      <FloatMenuItem
        icon={Trash2}
        destructive
        onSelect={() => run(() => editor.chain().focus().deleteTable().run())}
      >
        {t("Delete table")}
      </FloatMenuItem>
    </FloatMenu>
  );
}
