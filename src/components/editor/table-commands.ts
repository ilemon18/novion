import type { Node as PMNode } from "@tiptap/pm/model";
import { Selection, type EditorState, type Transaction } from "@tiptap/pm/state";
import {
  CellSelection,
  TableMap,
  deleteRow,
  deleteTable,
  isInTable,
  removeRow,
  rowIsHeader,
  selectedRect,
} from "@tiptap/pm/tables";

/**
 * Table editing commands that do not trust `editor.can().deleteRow()`.
 *
 * ProseMirror's `deleteRow` returns `true` when its dispatcher is missing, even
 * when the real transaction would refuse (a whole-table selection, or the only
 * row). The menu therefore asks these predicates instead, so a button is only
 * enabled when the edit can actually land.
 */

export type Dispatch = (tr: Transaction) => void;

/**
 * A row counts as empty only when it holds no text and no non-text content.
 *
 * Looking at `textContent` alone would treat an image, a formula or a hard
 * break as blank and let "Delete empty rows" throw the content away.
 */
export function rowIsEmpty(row: PMNode): boolean {
  let empty = true;
  row.descendants((node) => {
    if (!empty) return false;
    if (node.isText) {
      if ((node.text ?? "").trim().length > 0) empty = false;
      return false;
    }
    if (node.isLeaf) {
      empty = false;
      return false;
    }
    return true;
  });
  return empty;
}

/**
 * Row indexes of empty body rows. Header rows are never listed, and a table
 * without a header keeps at least one row so it does not disappear entirely.
 */
export function emptyBodyRows(table: PMNode): number[] {
  if (table.type.spec.tableRole !== "table") return [];
  const map = TableMap.get(table);
  let headerRows = 0;
  while (headerRows < table.childCount && rowIsHeader(map, table, headerRows)) {
    headerRows += 1;
  }
  const rows: number[] = [];
  for (let row = headerRows; row < table.childCount; row += 1) {
    if (rowIsEmpty(table.child(row))) rows.push(row);
  }
  if (headerRows === 0 && rows.length === table.childCount) rows.pop();
  return rows;
}

/** Mirrors the real `deleteRow` check: a whole-table row selection cannot delete. */
export function canDeleteRows(state: EditorState): boolean {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  return !(rect.top === 0 && rect.bottom === rect.map.height);
}

/** Mirrors the real `deleteColumn` check: a whole-table column selection cannot delete. */
export function canDeleteColumns(state: EditorState): boolean {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  return !(rect.left === 0 && rect.right === rect.map.width);
}

/** Delete every empty body row, preserving header rows and non-empty rows. */
export function deleteEmptyRows(state: EditorState, dispatch?: Dispatch): boolean {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const rows = emptyBodyRows(rect.table);
  if (rows.length === 0) return false;
  if (!dispatch) return true;

  const tr = state.tr;
  // Bottom-up, so the indexes of the rows that are still to be removed never
  // shift under us.
  for (const row of [...rows].reverse()) {
    removeRow(tr, rect, row);
    const table = rect.tableStart > 0 ? tr.doc.nodeAt(rect.tableStart - 1) : tr.doc;
    if (!table) break;
    rect.table = table;
    rect.map = TableMap.get(table);
  }
  dispatch(tr.scrollIntoView());
  return true;
}

/**
 * Backspace/Delete on a whole-row selection: delete the row only when every
 * selected row is empty. A selection with content keeps native behaviour.
 */
export function deleteSelectedEmptyRows(
  state: EditorState,
  dispatch?: Dispatch,
): boolean {
  const { selection } = state;
  if (!(selection instanceof CellSelection) || !selection.isRowSelection()) {
    return false;
  }
  const rect = selectedRect(state);
  for (let row = rect.top; row < rect.bottom; row += 1) {
    if (!rowIsEmpty(rect.table.child(row))) return false;
  }
  return deleteRow(state, dispatch);
}

/** The explicit shortcut: delete the current row, or the table when it is the last row. */
export function deleteRowOrTable(state: EditorState, dispatch?: Dispatch): boolean {
  if (!isInTable(state)) return false;
  return canDeleteRows(state) ? deleteRow(state, dispatch) : deleteTable(state, dispatch);
}

/**
 * Remove an empty paragraph directly next to a table and put the caret back
 * inside the table. The table itself is kept.
 */
export function deleteEmptyParagraphBesideTable(
  state: EditorState,
  dispatch?: Dispatch,
): boolean {
  const { selection } = state;
  if (!selection.empty) return false;
  const $from = selection.$from;
  if ($from.depth !== 1) return false;
  if ($from.parent.type.name !== "paragraph" || $from.parent.content.size !== 0) {
    return false;
  }

  const parent = $from.node(0);
  const index = $from.index(0);
  const tableBefore =
    index > 0 && parent.child(index - 1).type.spec.tableRole === "table";
  const tableAfter =
    index + 1 < parent.childCount && parent.child(index + 1).type.spec.tableRole === "table";
  if (!tableBefore && !tableAfter) return false;
  if (!dispatch) return true;

  const start = $from.before();
  const end = $from.after();
  const tr = state.tr.delete(start, end);
  if (tableBefore) {
    // The paragraph sat after the table: land at the end of its last cell.
    tr.setSelection(Selection.near(tr.doc.resolve(Math.max(1, start - 1)), -1));
  } else {
    // The paragraph sat before the table: land at the start of its first cell.
    const inside = Math.min(Math.max(1, start + 1), tr.doc.content.size);
    tr.setSelection(Selection.near(tr.doc.resolve(inside), 1));
  }
  dispatch(tr.scrollIntoView());
  return true;
}
