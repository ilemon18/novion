import { describe, expect, it } from "vitest";
import { quickScore, rankQuick } from "./quick-switcher";
import type { TreeNode } from "@/lib/tauri";

function node(id: string, name: string, extra: Partial<TreeNode> = {}): TreeNode {
  return {
    id,
    kind: "doc",
    name,
    parentId: null,
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

describe("quickScore", () => {
  it("ranks exact and prefix matches above scattered subsequences", () => {
    const exact = quickScore("Novion", "novion")!;
    const prefix = quickScore("Novion notes", "nov")!;
    const scattered = quickScore("New voice note", "nvn")!;
    expect(exact).toBeLessThan(prefix);
    expect(prefix).toBeLessThan(scattered);
  });

  it("returns null when the title cannot match", () => {
    expect(quickScore("Weekly report", "zzz")).toBeNull();
  });

  it("treats an empty query as a match", () => {
    expect(quickScore("Anything", "  ")).toBe(0);
  });
});

describe("rankQuick", () => {
  const nodes: Record<string, TreeNode> = {
    f_a: {
      id: "f_a",
      kind: "folder",
      name: "Work",
      parentId: null,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    d_a: node("d_a", "Roadmap", { parentId: "f_a", updatedAt: 10 }),
    d_b: node("d_b", "Reading list", { updatedAt: 50 }),
    d_trash: node("d_trash", "Roadmap old", { parentId: "f_trash", trashedAt: 5 }),
    f_trash: {
      id: "f_trash",
      kind: "folder",
      name: "Trash",
      parentId: null,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      builtin: "trash",
    },
    f_archived: {
      id: "f_archived",
      kind: "folder",
      name: "Archived",
      parentId: null,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      builtin: "completed",
    },
    d_archived: node("d_archived", "Old plan", { parentId: "f_archived", updatedAt: 99 }),
  };

  it("lists recent documents when the query is empty", () => {
    expect(rankQuick(nodes, "").map((row) => row.id)).toEqual([
      "d_archived",
      "d_b",
      "d_a",
    ]);
  });

  it("drops trashed documents and keeps folder crumbs", () => {
    const rows = rankQuick(nodes, "roadmap");
    expect(rows.map((row) => row.id)).toEqual(["d_a"]);
    expect(rows[0].crumb).toBe("Work");
  });

  it("matches by subsequence", () => {
    expect(rankQuick(nodes, "rdmp").map((row) => row.id)).toEqual(["d_a"]);
  });
});

it("ranks visited notes before applying the result limit", () => {
  const nodes = { a: node("a", "A", { updatedAt: 50 }), b: node("b", "B") };
  expect(rankQuick(nodes, "", 1, ["b"])[0].id).toBe("b");
});
