/**
 * Open document tabs, remembered per workspace root.
 *
 * Tabs are view state: `workspace.json` never changes when a tab is opened or
 * closed. Only the order and which tabs are pinned are persisted; the active
 * document keeps using the existing session memory (`docId`).
 *
 * This module is intentionally free of React and store imports so every rule
 * can be unit-tested without a mounted editor.
 */
export const TABS_VERSION = 1;

/** A hard ceiling protects startup from a hand-edited storage value. */
export const MAX_TABS = 200;

export interface TabsMemory {
  version: typeof TABS_VERSION;
  ids: string[];
  pinned: string[];
}

/** The slice of `Storage` we need — tests pass a plain object. */
export type PreferenceStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const KEY_PREFIX = "novion:tabs:";

export const EMPTY_TABS: TabsMemory = {
  version: TABS_VERSION,
  ids: [],
  pinned: [],
};

const keyFor = (rootPath: string) => KEY_PREFIX + (rootPath || "default");

function readStringIds(value: unknown, limit = MAX_TABS): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

/** Unique ids in display order, pinned first, pinned subset enforced. */
function normalize(idsValue: unknown, pinnedValue: unknown): TabsMemory {
  const ids = readStringIds(idsValue);
  const present = new Set(ids);
  const pinnedSet = new Set(
    readStringIds(pinnedValue).filter((id) => present.has(id)),
  );
  const ordered = [
    ...ids.filter((id) => pinnedSet.has(id)),
    ...ids.filter((id) => !pinnedSet.has(id)),
  ];
  return {
    version: TABS_VERSION,
    ids: ordered,
    pinned: ordered.filter((id) => pinnedSet.has(id)),
  };
}

export function sameTabs(a: TabsMemory, b: TabsMemory): boolean {
  return (
    a.ids.length === b.ids.length &&
    a.pinned.length === b.pinned.length &&
    a.ids.every((id, index) => id === b.ids[index]) &&
    a.pinned.every((id, index) => id === b.pinned[index])
  );
}

export function readTabs(store: PreferenceStore, rootPath: string): TabsMemory {
  let raw: string | null;
  try {
    raw = store.getItem(keyFor(rootPath));
  } catch {
    return EMPTY_TABS;
  }
  if (!raw) return EMPTY_TABS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_TABS;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_TABS;
  const record = parsed as { ids?: unknown; pinned?: unknown };
  return normalize(record.ids, record.pinned);
}

export function writeTabs(
  store: PreferenceStore,
  rootPath: string,
  memory: TabsMemory,
): void {
  try {
    if (memory.ids.length === 0) store.removeItem(keyFor(rootPath));
    else store.setItem(keyFor(rootPath), JSON.stringify(memory));
  } catch {
    // A full or unavailable localStorage must never break the editor.
  }
}

export function addTab(memory: TabsMemory, id: string): TabsMemory {
  const clean = id.trim();
  if (!clean || memory.ids.includes(clean)) return memory;
  const ids = [...memory.ids, clean];
  if (ids.length > MAX_TABS) {
    // At the defensive ceiling, drop the oldest unpinned tab rather than the
    // document the user just opened.
    const pinned = new Set(memory.pinned);
    const drop = ids.findIndex((tabId) => !pinned.has(tabId));
    if (drop >= 0) ids.splice(drop, 1);
    else ids.length = MAX_TABS;
  }
  return normalize(ids, memory.pinned);
}

export function removeTab(memory: TabsMemory, id: string): TabsMemory {
  if (!memory.ids.includes(id)) return memory;
  return normalize(
    memory.ids.filter((tabId) => tabId !== id),
    memory.pinned.filter((tabId) => tabId !== id),
  );
}

export function togglePinTab(memory: TabsMemory, id: string): TabsMemory {
  if (!memory.ids.includes(id)) return memory;
  const pinned = memory.pinned.includes(id);
  if (pinned) {
    const remaining = memory.pinned.filter((tabId) => tabId !== id);
    return normalize(
      [
        ...remaining,
        id,
        ...memory.ids.filter(
          (tabId) => tabId !== id && !remaining.includes(tabId),
        ),
      ],
      remaining,
    );
  }
  return normalize([...memory.pinned, id, ...memory.ids], [...memory.pinned, id]);
}

/** Keeps the target and every pinned tab; closes the rest. */
export function closeOthers(memory: TabsMemory, id: string): TabsMemory {
  if (!memory.ids.includes(id)) return memory;
  const keep = new Set([id, ...memory.pinned]);
  return normalize(
    memory.ids.filter((tabId) => keep.has(tabId)),
    memory.pinned,
  );
}

/** Closes unpinned tabs to the right of `id`; pinned tabs are protected. */
export function closeToRight(memory: TabsMemory, id: string): TabsMemory {
  const index = memory.ids.indexOf(id);
  if (index < 0) return memory;
  const pinned = new Set(memory.pinned);
  const ids = memory.ids.filter((tabId, at) => at <= index || pinned.has(tabId));
  return normalize(ids, memory.pinned);
}

/** Closes every unpinned tab; pinned tabs stay. */
export function closeUnpinned(memory: TabsMemory): TabsMemory {
  if (memory.pinned.length === 0) return EMPTY_TABS;
  return normalize(memory.pinned, memory.pinned);
}

export function pruneTabs(memory: TabsMemory, valid: ReadonlySet<string>): TabsMemory {
  const ids = memory.ids.filter((id) => valid.has(id));
  if (ids.length === memory.ids.length) return memory;
  return normalize(ids, memory.pinned);
}

/** Next tab to the right, else the left one, else nothing. */
export function neighborId(ids: readonly string[], id: string): string | null {
  const index = ids.indexOf(id);
  if (index < 0) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
