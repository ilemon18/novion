import { describe, expect, it, vi } from "vitest";
import { draftJournal } from "./draft-journal";
import { documentKey } from "./save-scheduler";
import { readPosition, savePosition } from "./reading-position";
import { closedAfter, emptyTrail, travel, visit } from "./navigation";

function storage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
    key: index => [...data.keys()][index] ?? null,
  };
}

describe("draft journal", () => {
  it("coalesces large documents and flushes the latest draft early", () => {
    vi.useFakeTimers();
    try {
      const journal = draftJournal(storage(), "run", vi.fn());
      const key = documentKey("/local", "large");
      const toJSON = vi.fn(() => ({ type: "doc" }));
      journal.change(key, { nodeSize: 600000, toJSON });
      vi.advanceTimersByTime(900);
      expect(toJSON).not.toHaveBeenCalled();
      journal.flush();
      expect(toJSON).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it("coalesces edits, groups title and body and isolates roots and runs", () => {
    const db = storage();
    const first = draftJournal(db, "first", vi.fn());
    const next = draftJournal(db, "next", vi.fn());
    const key = documentKey("/local", "note");
    const content = { type: "doc", content: [{ type: "paragraph" }] };
    const serialize = vi.fn(() => content);
    first.change(key, { toJSON: serialize });
    first.change(key, content);
    first.change(key + ":title", "latest");
    expect(db.length).toBe(0);
    first.flush();
    expect(serialize).not.toHaveBeenCalled();
    expect(first.recover("/local")).toEqual([]);
    expect(next.recover("/other")).toEqual([]);
    expect(next.recover("/local")).toMatchObject([{ id: "note", title: "latest", content }]);
    next.change(key, content);
    next.flush();
    next.change(key);
    expect(next.recover("/local")).toHaveLength(1);
    first.change(key);
    expect(next.recover("/local")[0].content).toBeUndefined();
    first.change(key + ":title");
    expect(db.length).toBe(0);
  });

  it("skips remote content and removes cancelled snapshots before the timer fires", () => {
    const db = storage();
    const journal = draftJournal(db, "run", vi.fn());
    const key = documentKey("/local", "a");
    journal.change(documentKey("http://localhost:8391", "a"), { type: "doc" });
    journal.change(key, { type: "doc" });
    journal.change(key);
    journal.flush();
    expect(db.length).toBe(0);
  });

  it("writes during continual typing and reports quota errors", () => {
    vi.useFakeTimers();
    try {
      const db = storage();
      const report = vi.fn();
      const journal = draftJournal(db, "run", report);
      const key = documentKey("/local", "a") + ":title";
      journal.change(key, "one");
      vi.advanceTimersByTime(250);
      journal.change(key, "two");
      vi.advanceTimersByTime(50);
      expect(draftJournal(db, "new", report).recover("/local")[0].title).toBe("two");
      db.setItem = () => { throw new Error("quota"); };
      journal.change(key, "three");
      journal.flush();
      expect(report).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

it("remembers the last 100 reading positions per workspace", () => {
  const db = storage();
  for (let i = 0; i <= 100; i++) savePosition(db, "/one", String(i), { cursor: i, top: i * 2 });
  expect(readPosition(db, "/one", "0")).toBeUndefined();
  expect(readPosition(db, "/two", "100")).toBeUndefined();
  expect(readPosition(db, "/one", "100")).toMatchObject({ cursor: 100, top: 200 });
});

it("skips missing notes, goes forward, and clears the forward branch on a new visit", () => {
  const trail = visit(visit(emptyTrail, "a"), "deleted");
  const back = travel(trail, "back", "c", id => id !== "deleted")!;
  expect(back.target).toBe("a");
  expect(travel(back.trail, "forward", "a", id => id !== "deleted")?.target).toBe("c");
  expect(visit(back.trail, "a").forward).toEqual([]);
});

it("reopens closed tabs in reverse order and forgets tabs already reopened", () => {
  expect(closedAfter(["a"], ["a","b","c"], ["a"])).toEqual(["c","b"]);
  expect(closedAfter(["c","b"], ["a"], ["a","c"])).toEqual(["b"]);
});
