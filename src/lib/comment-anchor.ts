import type { Node as PMNode } from "@tiptap/pm/model";

/**
 * Top-level block index that contains `from`.
 *
 * Comments anchor to a block (plus an excerpt) instead of a character range:
 * a block survives the usual edit inside it, and an index is trivial to store
 * and to jump back to without decorating the document.
 */
export function blockIndexAt(doc: PMNode, from: number): number {
  let pos = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const child = doc.child(index);
    // `<` and not `<=`: the end of one block is also the start of the next,
    // and a caret there belongs to the block it is entering.
    if (from < pos + child.nodeSize) return index;
    pos += child.nodeSize;
  }
  return Math.max(0, doc.childCount - 1);
}

/** Document position where the given top-level block starts. */
export function blockStart(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index && i < doc.childCount; i += 1) {
    pos += doc.child(i).nodeSize;
  }
  return pos;
}

/** The text under the current selection, trimmed for the anchor preview. */
export function selectionQuote(doc: PMNode, from: number, to: number): string {
  return doc.textBetween(from, to, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}
