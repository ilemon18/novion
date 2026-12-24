import type { TreeNode } from "@/lib/tauri";

export interface QuickRow {
  id: string;
  title: string;
  /** `A / B` — the folder chain, empty at the workspace root */
  crumb: string;
  updatedAt: number;
}

/**
 * Subsequence match with a gap penalty: `nvn` matches `Novion`, and a
 * contiguous hit always outranks a scattered one. Returns `null` for no match.
 */
export function quickScore(name: string, query: string): number | null {
  const haystack = name.toLowerCase();
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  if (haystack === needle) return -1000;
  if (haystack.startsWith(needle)) return -500 + (haystack.length - needle.length);
  const at = haystack.indexOf(needle);
  if (at >= 0) return -200 + at;

  let cursor = 0;
  let gaps = 0;
  let last: number | null = null;
  for (const ch of needle) {
    const found = haystack.indexOf(ch, cursor);
    if (found < 0) return null;
    if (last !== null) gaps += found - last - 1;
    last = found;
    cursor = found + 1;
  }
  return 100 + gaps;
}

function crumbOf(nodes: Record<string, TreeNode>, id: string): string {
  const names: string[] = [];
  let cur = nodes[id]?.parentId ? nodes[nodes[id].parentId as string] : undefined;
  let guard = 0;
  while (cur && !cur.builtin && guard++ < 32) {
    names.unshift(cur.name || "Untitled");
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return names.join(" / ");
}

function inTrash(nodes: Record<string, TreeNode>, id: string | null): boolean {
  let cur = id ? nodes[id] : undefined;
  let guard = 0;
  while (cur && guard++ < 64) {
    if (cur.trashedAt || cur.builtin === "trash") return true;
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return false;
}

/**
 * Documents for the ⌘P switcher: everything not in the trash. An empty query
 * means "recently edited"; otherwise results are ranked by title match first
 * and recency second. Pure and store-free so it can be unit tested.
 */
export function rankQuick(
  nodes: Record<string, TreeNode>,
  query: string,
  limit = 24,
  recent: string[] = [],
): QuickRow[] {
  const rows: (QuickRow & { score: number })[] = [];
  for (const node of Object.values(nodes)) {
    if (node.kind !== "doc" || node.builtin) continue;
    if (node.trashedAt || inTrash(nodes, node.parentId)) continue;
    const score = quickScore(node.name || "Untitled", query);
    if (score === null) continue;
    rows.push({
      id: node.id,
      title: node.name || "Untitled",
      crumb: crumbOf(nodes, node.id),
      updatedAt: node.updatedAt,
      score,
    });
  }
  const ranks = new Map(recent.map((id, index) => [id, index]));
  rows.sort((a, b) => a.score - b.score ||
    (ranks.get(a.id) ?? recent.length) - (ranks.get(b.id) ?? recent.length) ||
    b.updatedAt - a.updatedAt);
  return rows.slice(0, limit).map(({ score: _score, ...row }) => row);
}
