import { describe, expect, it } from "vitest";
import {
  EMPTY_TABS,
  currentSplit,
  splitTabs,
  addTab,
  closeOthers,
  closeToRight,
  closeUnpinned,
  moveTab,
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
    expect(readTabs(store, "/docs/Novion")).toEqual(memory(["d_1", "d_2", "d_3"], ["d_2"]));
    expect(readTabs(store, "/another")).toEqual(EMPTY_TABS);
  });

  it("removes the key when no tabs are left", () => {
    const store = fakeStore();
    writeTabs(store, "/one", memory(["d_1"]));
    writeTabs(store, "/one", EMPTY_TABS);
    expect(store.data.size).toBe(0);
  });

  it("adds without duplicates and keeps the open order", () => {
    const once = addTab(memory(["d_1"], ["d_1"]), "d_2");
    expect(once).toEqual(memory(["d_1", "d_2"], ["d_1"]));
    expect(addTab(once, "d_2")).toBe(once);
  });

  it("inserts a tab after an existing anchor", () => {
    expect(addTab(memory(["a", "b", "c"]), "n", "b")).toEqual(
      memory(["a", "b", "n", "c"]),
    );
  });

  it("appends when the tab anchor is missing", () => {
    expect(addTab(memory(["a", "b", "c"]), "n", "missing")).toEqual(
      memory(["a", "b", "c", "n"]),
    );
  });

  it("does not reorder an existing tab for an anchor request", () => {
    const base = memory(["a", "b", "c"]);
    expect(addTab(base, "b", "c")).toBe(base);
  });

  it("pins and unpins in place without losing the tab", () => {
    const pinned = togglePinTab(memory(["d_1", "d_2", "d_3"]), "d_2");
    expect(pinned).toEqual(memory(["d_1", "d_2", "d_3"], ["d_2"]));
    const unpinned = togglePinTab(pinned, "d_2");
    expect(unpinned).toEqual(memory(["d_1", "d_2", "d_3"], []));
    expect(removeTab(unpinned, "d_2")).toEqual(memory(["d_1", "d_3"]));
  });

  it("closes others and tabs to the right while protecting pinned tabs", () => {
    const base = memory(["d_1", "d_2", "d_3", "d_4"], ["d_2"]);
    expect(closeOthers(base, "d_1")).toEqual(memory(["d_1", "d_2"], ["d_2"]));
    expect(closeToRight(base, "d_1")).toEqual(memory(["d_1", "d_2"], ["d_2"]));
    expect(closeUnpinned(base)).toEqual(memory(["d_2"], ["d_2"]));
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

describe("moveTab", () => {
  it("moves a tab to the end and to the front", () => {
    const base = memory(["a", "b", "c"]);
    expect(moveTab(base, "a", 3)).toEqual(memory(["b", "c", "a"]));
    expect(moveTab(base, "c", 0)).toEqual(memory(["c", "a", "b"]));
  });

  it("moves a tab to the slot the drop indicator showed", () => {
    const base = memory(["a", "b", "c", "d"]);
    // boundary 2 = between b and c, whether crossing b from the left or right
    expect(moveTab(base, "a", 2)).toEqual(memory(["b", "a", "c", "d"]));
    expect(moveTab(base, "c", 2)).toEqual(memory(["a", "b", "c", "d"]));
    expect(moveTab(base, "d", 1)).toEqual(memory(["a", "d", "b", "c"]));
  });

  it("swaps adjacent tabs from either side of the boundary", () => {
    const base = memory(["a", "b", "c"]);
    expect(moveTab(base, "a", 2)).toEqual(memory(["b", "a", "c"]));
    expect(moveTab(base, "b", 1)).toEqual(memory(["a", "b", "c"]));
    expect(moveTab(base, "c", 1)).toEqual(memory(["a", "c", "b"]));
  });

  it("returns the same object when the position does not change", () => {
    const base = memory(["a", "b", "c"]);
    expect(moveTab(base, "b", 1)).toBe(base);
    expect(moveTab(base, "c", 2)).toBe(base);
  });

  it("returns the same object for an unknown tab", () => {
    const base = memory(["a", "b"]);
    expect(moveTab(base, "missing", 0)).toBe(base);
  });

  it("clamps out-of-range insertion indexes", () => {
    const base = memory(["a", "b", "c"]);
    expect(moveTab(base, "a", -5)).toEqual(memory(["a", "b", "c"]));
    expect(moveTab(base, "a", 99)).toEqual(memory(["b", "c", "a"]));
  });

  it("moves pinned tabs anywhere without changing the pinned set", () => {
    const base = memory(["a", "b", "c"], ["a"]);
    expect(moveTab(base, "a", 3)).toEqual(memory(["b", "c", "a"], ["a"]));
    expect(moveTab(base, "c", 0)).toEqual(memory(["c", "a", "b"], ["a"]));
  });

  it("persists the new order through readTabs", () => {
    const store = fakeStore();
    const moved = moveTab(memory(["a", "b", "c"], ["b"]), "c", 0);
    writeTabs(store, "/one", moved);
    expect(readTabs(store, "/one")).toEqual(memory(["c", "a", "b"], ["b"]));
  });
});

it("keeps panes stable on focus changes and clears a split when a tab leaves", () => {
  const open = ["a", "b", "c"];
  const pair = splitTabs("a", open, ["a", "closed", "c"]);
  expect(pair).toEqual(["a", "c"]);
  expect(currentSplit(pair, "c", open)).toBe(pair);
  expect(currentSplit(pair, "b", open)).toBeNull();
  expect(currentSplit(pair, "a", ["a", "b"])).toBeNull();
  expect(splitTabs("a", ["a"], ["a"])).toBeNull();
  expect(splitTabs("a", open, [])).toEqual(["a", "b"]);
});
