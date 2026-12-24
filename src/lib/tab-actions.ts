import { saveQueue, documentKey } from "@/lib/save-scheduler";
import { neighborId } from "@/lib/tabs-state";
import { useTabs } from "@/store/tabs";
import { useUi } from "@/store/ui";
import { useWorkspace } from "@/store/workspace";

function activeDocId(): string | null {
  const state = useWorkspace.getState();
  const id = state.selectedId;
  return id && state.nodes[id]?.kind === "doc" ? id : null;
}

function flushTab(id: string): void {
  // Closing or evicting a view must never discard a debounced edit. The
  // scheduler is keyed per document, so unrelated tabs are untouched.
  const key = documentKey(useWorkspace.getState().rootPath, id);
  void saveQueue.flush(key);
  void saveQueue.flush(key + ":title");
}

export function tabsEnabled(): boolean {
  return useUi.getState().features.tabs;
}

export function activeTabId(): string | null {
  if (!tabsEnabled()) return null;
  const id = activeDocId();
  return id && useTabs.getState().ids.includes(id) ? id : null;
}

export function canCycleTabs(): boolean {
  return tabsEnabled() && useTabs.getState().ids.length > 1;
}

export function activateTab(id: string): void {
  useWorkspace.getState().select(id);
}

export function closeTab(id: string): void {
  const tabs = useTabs.getState();
  if (!tabs.ids.includes(id)) return;
  const active = activeDocId();
  const wasActive = active === id;
  const fallback = wasActive
    ? neighborId(tabs.ids, id) ?? tabs.pinned.find((tabId) => tabId !== id) ?? null
    : null;

  flushTab(id);
  tabs.close(id);
  if (wasActive) useWorkspace.getState().select(fallback);
}

export function closeActiveTab(): void {
  const id = activeTabId();
  if (id) closeTab(id);
}

export function closeOtherTabs(id: string): void {
  const tabs = useTabs.getState();
  if (!tabs.ids.includes(id)) return;
  const keep = new Set([id, ...tabs.pinned]);
  for (const tabId of tabs.ids) {
    if (!keep.has(tabId)) flushTab(tabId);
  }
  tabs.closeOthers(id);
  useWorkspace.getState().select(id);
}

export function closeActiveOtherTabs(): void {
  const id = activeTabId();
  if (id) closeOtherTabs(id);
}

export function closeTabsToRight(id: string): void {
  const tabs = useTabs.getState();
  const index = tabs.ids.indexOf(id);
  if (index < 0) return;
  const active = activeDocId();
  const pinned = new Set(tabs.pinned);
  const removed = tabs.ids.slice(index + 1).filter((tabId) => !pinned.has(tabId));
  for (const tabId of removed) flushTab(tabId);
  tabs.closeToRight(id);
  if (active && removed.includes(active)) useWorkspace.getState().select(id);
}

export function closeActiveTabsToRight(): void {
  const id = activeTabId();
  if (id) closeTabsToRight(id);
}

export function closeAllTabs(): void {
  const tabs = useTabs.getState();
  const active = activeDocId();
  const removed = tabs.ids.filter((id) => !tabs.pinned.includes(id));
  for (const id of removed) flushTab(id);
  tabs.closeAll();
  if (active && removed.includes(active)) {
    const pinned = useTabs.getState().pinned;
    useWorkspace.getState().select(pinned[0] ?? null);
  }
}

export function toggleActiveTabPin(): void {
  const id = activeTabId();
  if (id) useTabs.getState().togglePin(id);
}

export function canPinActiveTab(): boolean {
  return activeTabId() !== null;
}

export function activeTabPinned(): boolean {
  const id = activeTabId();
  return !!id && useTabs.getState().pinned.includes(id);
}

export function hasOtherCloseableTabs(): boolean {
  const id = activeTabId();
  if (!id) return false;
  const tabs = useTabs.getState();
  return tabs.ids.some((tabId) => tabId !== id && !tabs.pinned.includes(tabId));
}

export function hasCloseableTabsToRight(): boolean {
  const id = activeTabId();
  if (!id) return false;
  const tabs = useTabs.getState();
  const index = tabs.ids.indexOf(id);
  return index >= 0 && tabs.ids.slice(index + 1).some((tabId) => !tabs.pinned.includes(tabId));
}

export function hasCloseableTabs(): boolean {
  if (!tabsEnabled()) return false;
  const tabs = useTabs.getState();
  return tabs.ids.some((tabId) => !tabs.pinned.includes(tabId));
}

export function cycleTab(delta: number): void {
  const ids = useTabs.getState().ids;
  if (ids.length < 2) return;
  const active = activeDocId();
  const index = active ? ids.indexOf(active) : -1;
  const next = ids[(index + delta + ids.length) % ids.length] ?? ids[0];
  if (next) useWorkspace.getState().select(next);
}
