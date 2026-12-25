import { prepareSnapshot } from "@/components/editor/doc-content";

export interface RecoveryDraft {
  id: string;
  time: number;
  title?: string;
  content?: unknown;
  keys: string[];
}

function validNode(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const node = value as { type?: unknown; content?: unknown };
  return typeof node.type === "string" && (node.content === undefined ||
    (Array.isArray(node.content) && node.content.every(validNode)));
}

const prefix = (root: string) => "novion:draft:v1:" + JSON.stringify(root) + ":";
const session = String(Date.now());

/** Each run owns separate keys, so editing again cannot overwrite a previous recovery. */
export function draftJournal(store: Storage, run: string, report: () => void) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pending = new Map<string, () => void>();
  function change(key: string, draft?: unknown) {
    if (!key.startsWith("[")) return;
    const title = key.endsWith(":title");
    const [root, id] = JSON.parse(key.replace(/:title$/, ""));
    if (!root || /^https?:/i.test(root)) return;
    const name = prefix(root) + run + ":" + id + (title ? ":title" : ":body");
    if (draft === undefined) {
      clearTimeout(timers.get(name));
      timers.delete(name);
      pending.delete(name);
      try { store.removeItem(name); } catch { report(); }
      return;
    }
    // Coalesce immutable editor snapshots without serializing on the input path.
    pending.set(name, () => {
      const data = title ? { title: draft } : { content: prepareSnapshot(draft, root) };
      store.setItem(name, JSON.stringify({ run, id, time: Date.now(), ...data }));
    });
    // ProseMirror maintains nodeSize incrementally. Avoid walking the tree here.
    const size = (draft as { nodeSize?: number } | null)?.nodeSize ?? 0;
    const delay = size >= 500_000 ? 1200 : size >= 100_000 ? 600 : 300;
    if (!timers.has(name)) timers.set(name, setTimeout(() => write(name), delay));
  }

  function write(name: string) {
    clearTimeout(timers.get(name));
    timers.delete(name);
    const save = pending.get(name);
    pending.delete(name);
    try { save?.(); } catch { report(); }
  }

  function recover(root: string) {
    const groups = new Map<string, RecoveryDraft>();
    if (!root || /^https?:/i.test(root)) return [];
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i);
      if (!name?.startsWith(prefix(root))) continue;
      try {
        const row = JSON.parse(store.getItem(name) ?? "null");
        if (!row || row.run === run || typeof row.run !== "string" ||
            typeof row.id !== "string" || !Number.isFinite(row.time)) continue;
        const title = typeof row.title === "string";
        if (!title && (row.content?.type !== "doc" || !validNode(row.content))) continue;
        const group = JSON.stringify([row.run, row.id]);
        const item: RecoveryDraft = groups.get(group) ?? { id: row.id, time: 0, keys: [] };
        if (title) item.title = row.title;
        else item.content = row.content;
        item.time = Math.max(item.time, row.time);
        item.keys.push(name);
        groups.set(group, item);
      } catch { /* isolate damaged records */ }
    }
    return [...groups.values()].sort((a, b) => b.time - a.time);
  }
  function hasDraft(root: string) {
    if (!root || /^https?:/i.test(root)) return false;
    const start = prefix(root);
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i);
      if (name?.startsWith(start) && !name.startsWith(start + run + ":")) return true;
    }
    return false;
  }

  return { change, recover, hasDraft, flush: () => [...pending.keys()].forEach(write) };
}

export const journal = typeof window === "undefined" ? null :
  draftJournal(window.localStorage, session, () => window.dispatchEvent(new Event("novion:draft-error")));

if (journal) window.addEventListener("pagehide", journal.flush);
