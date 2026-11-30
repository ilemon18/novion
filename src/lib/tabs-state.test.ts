import { describe, expect, it } from "vitest";
import {
  EMPTY_TABS,
  addTab,
  closeOthers,
  closeToRight,
  closeUnpinned,
  neighborId,
  pruneTabs,
  readTabs,
  removeTab,
  togglePinTab,
  writeTabs,
  type PreferenceStore,
  type TabsMemory,
} from "./tabs-state";

function fakeStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const store: PreferenceStore & { data: Map<string, string> } = {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
  return store;
}

const memory = (ids: string[], pinned: string[] = []): TabsMemory => ({
  version: 1,
  ids,
  pinned,
});

describe("tabs memory", () => {
  it("round-trips the order and pinned tabs per workspace root", () => {
    const store = fakeStore();
    writeTabs(store, "/docs/Novion", memory(["d_1", "d_2", "d_3"], ["d_2"]));
    expect(readTabs(store, "/docs/Novion")).toEqual(memory(["d_2", "d_1", "d_3"], ["d_2"]));
    expect(readTabs(store, "/another")).toEqual(EMPTY_TABS);
  });

  it("removes the key when no tabs are left", () => {
    const store = fakeStore();
    writeTabs(store, "/one", memory(["d_1"]));
    writeTabs(store, "/one", EMPTY_TABS);
    expect(store.data.size).toBe(0);
  });

  it("adds without duplicates and keeps pinned ids at the front", () => {
    const once = addTab(memory(["d_1"], ["d_1"]), "d_2");
    expect(once).toEqual(memory(["d_1", "d_2"], ["d_1"]));
    expect(addTab(once, "d_2")).toBe(once);
  });

  it("pins and unpins without losing the tab", () => {
    const pinned = togglePinTab(memory(["d_1", "d_2", "d_3"]), "d_2");
    expect(pinned).toEqual(memory(["d_2", "d_1", "d_3"], ["d_2"]));
    const unpinned = togglePinTab(pinned, "d_2");
    expect(unpinned).toEqual(memory(["d_2", "d_1", "d_3"], []));
    expect(removeTab(unpinned, "d_2")).toEqual(memory(["d_1", "d_3"]));
  });

  it("closes others and tabs to the right while protecting pinned tabs", () => {
    const base = memory(["d_1", "d_2", "d_3", "d_4"], ["d_3"]);
    expect(closeOthers(base, "d_2")).toEqual(memory(["d_3", "d_2"], ["d_3"]));
    expect(closeToRight(base, "d_1")).toEqual(memory(["d_3", "d_1"], ["d_3"]));
    expect(closeUnpinned(base)).toEqual(memory(["d_3"], ["d_3"]));
  });

  it("prunes tabs whose documents are gone", () => {
    const base = memory(["d_1", "d_2", "d_3"], ["d_2"]);
    expect(pruneTabs(base, new Set(["d_1", "d_3"]))).toEqual(memory(["d_1", "d_3"]));
  });

  it("picks the right neighbour, then the left one", () => {
    expect(neighborId(["a", "b", "c"], "b")).toBe("c");
    expect(neighborId(["a", "b", "c"], "c")).toBe("b");
    expect(neighborId(["a"], "a")).toBeNull();
  });

  it("treats corrupt or foreign values as no tabs", () => {
    for (const raw of ["{not json", "null", "[]", '{"ids":"d_1"}', '{"ids":[1,2]}']) {
      const store = fakeStore({ "novion:tabs:/one": raw });
      expect(readTabs(store, "/one")).toEqual(EMPTY_TABS);
    }
  });

  it("survives a store that refuses to write", () => {
    const store: PreferenceStore = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => writeTabs(store, "/one", memory(["d_1"]))).not.toThrow();
  });
});
