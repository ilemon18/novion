import { Schema, type Node as PMNode } from "@tiptap/pm/model";
import {
  EditorState,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { CellSelection, isInTable, tableNodes } from "@tiptap/pm/tables";
import { describe, expect, it } from "vitest";
import {
  canDeleteColumns,
  canDeleteRows,
  deleteEmptyParagraphBesideTable,
  deleteEmptyRows,
  deleteRowOrTable,
  deleteSelectedEmptyRows,
  emptyBodyRows,
} from "./table-commands";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    text: { group: "inline" },
    hardBreak: { group: "inline", inline: true },
    image: { group: "block", atom: true },
    mathBlock: { group: "block", atom: true },
    ...tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} }),
  },
});

const paragraph = (text = "") =>
  schema.node("paragraph", null, text ? schema.text(text) : undefined);
const cell = (blocks: PMNode[] = [paragraph()]) => schema.nodes.table_cell.create(null, blocks);
const headerCell = (text = "") =>
  schema.nodes.table_header.create(null, [paragraph(text)]);
const row = (...cells: PMNode[]) => schema.nodes.table_row.create(null, cells);
const table = (...rows: PMNode[]) => schema.nodes.table.create(null, rows);
const doc = (...blocks: PMNode[]) => schema.nodes.doc.create(null, blocks);

/** Position immediately before the cell node (what CellSelection wants). */
function cellPos(docNode: PMNode, tablePos: number, rowIndex: number, cellIndex = 0): number {
  const tableNode = docNode.nodeAt(tablePos);
  if (!tableNode) throw new Error("no table at position");
  let pos = tablePos + 1;
  for (let index = 0; index < rowIndex; index += 1) {
    pos += tableNode.child(index).nodeSize;
  }
  const rowNode = tableNode.child(rowIndex);
  pos += 1;
  for (let index = 0; index < cellIndex; index += 1) {
    pos += rowNode.child(index).nodeSize;
  }
  return pos;
}

/** Text cursor at the end of the first paragraph of a cell. */
function textPos(docNode: PMNode, tablePos: number, rowIndex: number, cellIndex = 0): number {
  const tableNode = docNode.nodeAt(tablePos);
  if (!tableNode) throw new Error("no table at position");
  const before = cellPos(docNode, tablePos, rowIndex, cellIndex);
  const cellNode = tableNode.child(rowIndex).child(cellIndex);
  return before + 2 + cellNode.child(0).textContent.length;
}

function textState(docNode: PMNode, pos: number): EditorState {
  return EditorState.create({ schema, doc: docNode, selection: TextSelection.create(docNode, pos) });
}

function apply(state: EditorState, tr: Transaction | null): EditorState {
  if (!tr) throw new Error("command dispatched no transaction");
  return state.apply(tr);
}

describe("table commands", () => {
  it("does not claim a one-row table can lose a row", () => {
    const tableNode = table(row(cell([paragraph("a")]), cell([paragraph("b")])));
    const docNode = doc(tableNode);
    const state = textState(docNode, textPos(docNode, 0, 0));

    // This is exactly the case `editor.can().deleteRow()` gets wrong: it says
    // true without a dispatcher even though the real edit refuses.
    expect(canDeleteRows(state)).toBe(false);
    expect(canDeleteColumns(state)).toBe(true);
  });

  it("deletes the whole table when the last remaining row cannot be deleted", () => {
    const intro = paragraph("before");
    const tableNode = table(row(cell([paragraph("only")]), cell([paragraph("row")])));
    const docNode = doc(intro, tableNode);
    const tablePos = intro.nodeSize;
    const state = textState(docNode, textPos(docNode, tablePos, 0));

    let tr: Transaction | null = null;
    expect(deleteRowOrTable(state, (next) => (tr = next))).toBe(true);
    const next = apply(state, tr);

    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("removes only empty body rows, preserving the header and rich content", () => {
    const tableNode = table(
      row(headerCell("H1"), headerCell("H2")),
      row(cell(), cell()),
      row(cell([paragraph(""), schema.nodes.image.create()]), cell()),
      row(cell([paragraph(""), schema.nodes.mathBlock.create()]), cell()),
      row(cell(), cell()),
    );
    const docNode = doc(tableNode);

    expect(emptyBodyRows(tableNode)).toEqual([1, 4]);

    const state = textState(docNode, textPos(docNode, 0, 1));
    let tr: Transaction | null = null;
    expect(deleteEmptyRows(state, (next) => (tr = next))).toBe(true);
    const next = apply(state, tr);
    const nextTable = next.doc.firstChild;
    if (!nextTable) throw new Error("table disappeared");

    expect(nextTable.type.name).toBe("table");
    expect(nextTable.childCount).toBe(3);
    expect(nextTable.child(0).firstChild?.type.name).toBe("table_header");
    expect(nextTable.child(1).firstChild?.child(1).type.name).toBe("image");
    expect(nextTable.child(2).firstChild?.child(1).type.name).toBe("mathBlock");
  });

  it("deletes an empty whole-row selection on Backspace", () => {
    const tableNode = table(
      row(headerCell("H1"), headerCell("H2")),
      row(cell(), cell()),
      row(cell([paragraph("keep")]), cell([paragraph("me")])),
    );
    const docNode = doc(tableNode);
    const selection = CellSelection.rowSelection(
      docNode.resolve(cellPos(docNode, 0, 1, 0)),
    );
    expect(selection.isRowSelection()).toBe(true);
    const state = EditorState.create({ schema, doc: docNode, selection });

    let tr: Transaction | null = null;
    expect(deleteSelectedEmptyRows(state, (next) => (tr = next))).toBe(true);
    const next = apply(state, tr);
    const nextTable = next.doc.firstChild;
    if (!nextTable) throw new Error("table disappeared");

    expect(nextTable.childCount).toBe(2);
    expect(nextTable.child(0).firstChild?.type.name).toBe("table_header");
    expect(nextTable.child(1).firstChild?.textContent).toBe("keep");
  });

  it("removes an empty paragraph right after a table and keeps the table", () => {
    const tableNode = table(
      row(headerCell("H1"), headerCell("H2")),
      row(cell([paragraph("body")]), cell([paragraph("")])),
    );
    const docNode = doc(tableNode, paragraph());
    const state = textState(docNode, tableNode.nodeSize + 1);

    let tr: Transaction | null = null;
    expect(deleteEmptyParagraphBesideTable(state, (next) => (tr = next))).toBe(true);
    const next = apply(state, tr);

    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild?.type.name).toBe("table");
    expect(isInTable(next)).toBe(true);
  });
});
