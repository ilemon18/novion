import { create } from "zustand";
import {
  EMPTY_TABS,
  addTab,
  closeOthers,
  closeToRight,
  closeUnpinned,
  moveTab,
  pruneTabs,
  readTabs,
  removeTab,
  sameTabs,
  togglePinTab,
  writeTabs,
  type TabsMemory,
} from "@/lib/tabs-state";

export interface TabsState {
  /** workspace root the current tab list belongs to */
  rootPath: string;
  ids: string[];
  pinned: string[];
  /** Loads (or switches to) the tab list for `rootPath`. */
  load: (rootPath: string) => void;
  /** Adds a tab if it is not already open, optionally after an anchor tab. */
  open: (id: string, afterId?: string | null) => void;
  close: (id: string) => void;
  closeOthers: (id: string) => void;
  closeToRight: (id: string) => void;
  closeAll: () => void;
  togglePin: (id: string) => void;
  /** Moves a tab to an insertion boundary in the current display order. */
  move: (id: string, toIndex: number) => void;
  /** Drops tabs whose documents no longer exist. */
  prune: (valid: ReadonlySet<string>) => void;
}

function memoryOf(state: Pick<TabsState, "ids" | "pinned">): TabsMemory {
  return { version: 1, ids: state.ids, pinned: state.pinned };
}

function persist(rootPath: string, memory: TabsMemory): void {
  if (!rootPath) return;
  writeTabs(localStorage, rootPath, memory);
}

export const useTabs = create<TabsState>((set, get) => {
  const commit = (next: TabsMemory) => {
    const state = get();
    if (sameTabs(memoryOf(state), next)) return;
    persist(state.rootPath, next);
    set({ ids: next.ids, pinned: next.pinned });
  };

  return {
    rootPath: "",
    ids: EMPTY_TABS.ids,
    pinned: EMPTY_TABS.pinned,

    load: (rootPath) => {
      if (!rootPath || get().rootPath === rootPath) return;
      const memory = readTabs(localStorage, rootPath);
      set({ rootPath, ids: memory.ids, pinned: memory.pinned });
    },

    open: (id, afterId) => {
      const state = get();
      if (!state.rootPath) return;
      commit(addTab(memoryOf(state), id, afterId));
    },

    close: (id) => {
      const state = get();
      if (!state.rootPath) return;
      commit(removeTab(memoryOf(state), id));
    },

    closeOthers: (id) => {
      const state = get();
      if (!state.rootPath) return;
      commit(closeOthers(memoryOf(state), id));
    },

    closeToRight: (id) => {
      const state = get();
      if (!state.rootPath) return;
      commit(closeToRight(memoryOf(state), id));
    },

    closeAll: () => {
      const state = get();
      if (!state.rootPath) return;
      commit(closeUnpinned(memoryOf(state)));
    },

    togglePin: (id) => {
      const state = get();
      if (!state.rootPath) return;
      commit(togglePinTab(memoryOf(state), id));
    },

    move: (id, toIndex) => {
      const state = get();
      if (!state.rootPath) return;
      commit(moveTab(memoryOf(state), id, toIndex));
    },

    prune: (valid) => {
      const state = get();
      if (!state.rootPath) return;
      commit(pruneTabs(memoryOf(state), valid));
    },
  };
});
