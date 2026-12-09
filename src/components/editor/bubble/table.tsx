import {
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  ChevronDown,
  Eraser,
  TableCellsMerge,
  TableCellsSplit,
  Trash2,
} from "lucide-react";
import type { Transaction } from "@tiptap/pm/state";
import { isInTable, selectedRect } from "@tiptap/pm/tables";
import { useT } from "@/i18n";
import {
  canDeleteColumns,
  canDeleteRows,
  deleteEmptyRows,
  emptyBodyRows,
} from "../table-commands";
import { Panel, PanelItem, type PanelControlProps } from "./parts";

/**
 * The table menu, drawn only while the caret is inside a table.
 *
 * Insert and merge entries still ask `editor.can()` live. Deletes use the
 * predicates in `table-commands.ts`, because ProseMirror's own `deleteRow` /
 * `deleteColumn` report `true` without a dispatcher even when the real edit
 * would refuse (the last row, or a whole-table selection).
 */
export function TableActions({ editor, open, onToggle, onClose }: PanelControlProps) {
  const t = useT();
  const run = (action: () => void) => {
    action();
    onClose();
  };
  const state = editor.state;
  const emptyRows = isInTable(state) ? emptyBodyRows(selectedRect(state).table) : [];
  const dispatch = (tr: Transaction) => {
    editor.view.dispatch(tr);
  };

  return (
    <div className="relative">
      <button
        type="button"
        title={t("Table actions")}
        aria-label={t("Table actions")}
        onClick={onToggle}
        className="flex h-7 items-center gap-1 rounded-md px-1.5 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <TableCellsMerge className="size-4" />
        {t("Table")}
        <ChevronDown className="size-3.5 opacity-60" />
      </button>
      {open && (
        <Panel align="end" width={176}>
          <PanelItem
            disabled={!editor.can().addRowBefore()}
            onClick={() => run(() => editor.chain().focus().addRowBefore().run())}
          >
            <ArrowUpToLine className="size-4" />
            {t("Insert row above")}
          </PanelItem>
          <PanelItem
            disabled={!editor.can().addRowAfter()}
            onClick={() => run(() => editor.chain().focus().addRowAfter().run())}
          >
            <ArrowDownToLine className="size-4" />
            {t("Insert row below")}
          </PanelItem>
          <PanelItem
            disabled={!editor.can().addColumnBefore()}
            onClick={() => run(() => editor.chain().focus().addColumnBefore().run())}
          >
            <ArrowLeftToLine className="size-4" />
            {t("Insert column left")}
          </PanelItem>
          <PanelItem
            disabled={!editor.can().addColumnAfter()}
            onClick={() => run(() => editor.chain().focus().addColumnAfter().run())}
          >
            <ArrowRightToLine className="size-4" />
            {t("Insert column right")}
          </PanelItem>
          <div className="my-1 h-px bg-border" />
          <PanelItem
            disabled={!editor.can().mergeCells()}
            onClick={() => run(() => editor.chain().focus().mergeCells().run())}
          >
            <TableCellsMerge className="size-4" />
            {t("Merge cells")}
          </PanelItem>
          <PanelItem
            disabled={!editor.can().splitCell()}
            onClick={() => run(() => editor.chain().focus().splitCell().run())}
          >
            <TableCellsSplit className="size-4" />
            {t("Split cell")}
          </PanelItem>
          <PanelItem onClick={() => run(() => editor.chain().focus().toggleHeaderRow().run())}>
            {t("Toggle header row")}
          </PanelItem>
          <div className="my-1 h-px bg-border" />
          <PanelItem
            disabled={!canDeleteRows(state)}
            onClick={() => run(() => editor.chain().focus().deleteRow().run())}
          >
            <Trash2 className="size-4" />
            {t("Delete row")}
          </PanelItem>
          <PanelItem
            disabled={!canDeleteColumns(state)}
            onClick={() => run(() => editor.chain().focus().deleteColumn().run())}
          >
            <Trash2 className="size-4" />
            {t("Delete column")}
          </PanelItem>
          <PanelItem
            disabled={emptyRows.length === 0}
            onClick={() => run(() => deleteEmptyRows(editor.state, dispatch))}
          >
            <Eraser className="size-4" />
            {t("Delete empty rows")}
          </PanelItem>
          <PanelItem destructive onClick={() => run(() => editor.chain().focus().deleteTable().run())}>
            <Trash2 className="size-4" />
            {t("Delete table")}
          </PanelItem>
        </Panel>
      )}
    </div>
  );
}
