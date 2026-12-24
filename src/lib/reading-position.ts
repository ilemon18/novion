import type { PreferenceStore } from "./session-state";

export interface Position { top: number; cursor: number }
type Row = Position & { id: string };
const key = (root: string) => "novion:reading:" + root;

function rows(store: PreferenceStore, root: string): Row[] {
  try {
    const list = JSON.parse(store.getItem(key(root)) ?? "[]");
    return Array.isArray(list) ? list.filter(row =>
      typeof row?.id === "string" && Number.isFinite(row.top) && row.top >= 0 &&
      Number.isSafeInteger(row.cursor) && row.cursor >= 0) : [];
  } catch { return []; }
}

export function readPosition(store: PreferenceStore, root: string, id: string) {
  return rows(store, root).find(row => row.id === id);
}

export function savePosition(store: PreferenceStore, root: string, id: string, position: Position) {
  try {
    const previous = rows(store, root).filter(row => row.id !== id);
    store.setItem(key(root), JSON.stringify([{ ...position, id }, ...previous.slice(0, 99)]));
  } catch { /* reading preferences must never interrupt editing */ }
}
