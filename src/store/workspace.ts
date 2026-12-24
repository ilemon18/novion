import { create } from "zustand";
import {
  api,
  errorCode,
  errorMessage,
  type NodeKind,
  type TreeNode,
  type Workspace,
} from "@/lib/tauri";
import { canHostChildren } from "@/lib/tree-targets";
import { readCollapsedFolders, saveCollapsedFolders } from "@/lib/folder-state";
import {
  EMPTY_SESSION,
  readSession,
  writeSession,
  type SessionMemory,
} from "@/lib/session-state";
import { t } from "@/i18n";
import { useUi } from "@/store/ui";
import { useTabs } from "@/store/tabs";

export type { NodeKind, TreeNode };

export interface WorkspaceState {
  ready: boolean;
  rootPath: string;
  nodes: Record<string, TreeNode>;
  /** parentId ("" = root) -> ordered child ids */
  children: Record<string, string[]>;
  selectedId: string | null;
  expanded: Record<string, boolean>;
  /**
   * Last "reveal this folder in the sidebar" request. The nonce makes a repeat
   * click on the same breadcrumb scroll again; the sidebar consumes it and
   * never changes the selection, so the open document stays open.
   */
  focusRequest: { id: string; nonce: number } | null;
  /** Asks the sidebar to open its inline rename field for `id` (palette ⇄ tree). */
  renameRequest: { id: string; nonce: number } | null;
  /**
   * Where the user left off in this workspace: the open document, the sidebar
   * scroll offset and the unfolded system sections. Mirrored into localStorage
   * so the next launch can open the same page.
   */
  memory: SessionMemory;
  /**
   * Tree snapshots for ⌘Z. Dragging, renaming, archiving and moving to the
   * trash all rewrite `workspace.json`, so undo is the same write with an
   * older tree. Document bodies keep their own editor-level history.
   */
  undoStack: Workspace[];
  redoStack: Workspace[];
  /** Optimistic-concurrency revision of the tree currently on screen. */
  rev: number;
  busy: boolean;
  error: string | null;
  /** Blocking workspace failure, e.g. selected iCloud storage is unavailable. */
  fatal: { code: string; message: string } | null;

  init: () => Promise<void>;
  apply: (ws: Workspace) => void;
  /** Full re-index after the workspace root changed (storage switch). */
  adopt: (ws: Workspace, root: string) => void;
  setError: (msg: string | null) => void;
  clearFatal: () => void;
  select: (id: string | null) => void;
  /** Closes the open document/tab without touching the file. */
  closeDoc: (id: string) => void;
  /** Expands every ancestor of `id` then selects it (search jumps). */
  reveal: (id: string) => void;
  /** Expands a folder (and its ancestors) and asks the sidebar to scroll to it. */
  focusFolder: (id: string) => void;
  /** Opens the sidebar's inline rename field for `id`, expanding its parents. */
  requestRename: (id: string) => void;
  toggleExpand: (id: string) => void;
  /** Records the sidebar tree offset and the doc/section parts of the scene. */
  rememberTreeScroll: (top: number) => void;
  rememberSection: (key: keyof SessionMemory["sections"], open: boolean) => void;
  createDoc: (parentId: string | null, tabAfterId?: string | null) => Promise<string | null>;
  createFolder: (parentId: string | null) => Promise<void>;
  rename: (id: string, name: string, strict?: boolean) => Promise<void>;
  remove: (id: string) => Promise<void>;
  setCompleted: (id: string, completed: boolean) => Promise<void>;
  setPinned: (id: string, pinned: boolean) => Promise<void>;
  expandAll: () => void;
  collapseAll: () => void;
  restore: (id: string) => Promise<void>;
  purge: (id: string) => Promise<void>;
  emptyTrash: () => Promise<void>;
  move: (id: string, parentId: string | null, index: number) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

const ROOT = "";

/** Deep enough for a long organising session, small enough to stay free. */
const HISTORY_LIMIT = 30;

/** The live tree shaped exactly like `workspace.json`. */
function workspaceOf(state: WorkspaceState): Workspace {
  return {
    version: 1,
    rev: state.rev,
    updatedAt: Date.now(),
    nodes: Object.values(state.nodes),
  };
}

function pushHistory(stack: Workspace[], snapshot: Workspace): Workspace[] {
  return [...stack, snapshot].slice(-HISTORY_LIMIT);
}

/** Stable ids of the two system folders, mirrored from the Rust side. */
export const COMPLETED_ID = "f_completed";
export const TRASH_ID = "f_trash";

function sameNode(old: TreeNode, next: TreeNode): boolean {
  return (
    old.kind === next.kind &&
    old.name === next.name &&
    old.parentId === next.parentId &&
    old.order === next.order &&
    old.updatedAt === next.updatedAt &&
    old.builtin === next.builtin &&
    old.originParent === next.originParent &&
    old.completedAt === next.completedAt &&
    old.trashedAt === next.trashedAt &&
    old.pinnedAt === next.pinnedAt
  );
}

/**
 * Re-indexes the flat node list into `nodes` + `children`.
 *
 * Unchanged nodes keep their previous object identity, and when *nothing* at all
 * changed the previous containers are returned as well: a workspace write that
 * resolved to the same tree (a rename that was a no-op, an optimistic update the
 * backend echoed back) then costs zero re-renders.
 */
function indexWorkspace(
  ws: Workspace,
  prev: Record<string, TreeNode>,
  prevChildren?: Record<string, string[]>,
) {
  const nodes: Record<string, TreeNode> = {};
  const children: Record<string, string[]> = { [ROOT]: [] };
  let changed = Object.keys(prev).length !== ws.nodes.length;

  for (const n of ws.nodes) {
    const old = prev[n.id];
    // keep object identity when nothing changed so memoised rows stay quiet
    if (old && sameNode(old, n)) {
      nodes[n.id] = old;
    } else {
      nodes[n.id] = n;
      changed = true;
    }
    const key = n.parentId ?? ROOT;
    (children[key] ??= []).push(n.id);
    if (n.kind === "folder") children[n.id] ??= [];
  }

  if (!changed) return { nodes: prev, children: prevChildren ?? children, changed };

  for (const key of Object.keys(children)) {
    // pinned documents float to the top of their folder, mirroring the Rust
    // `siblings()` ordering so drag & drop indices agree with what is rendered
    children[key].sort((a, b) => {
      const na = nodes[a];
      const nb = nodes[b];
      const pa = na?.pinnedAt ?? 0;
      const pb = nb?.pinnedAt ?? 0;
      if (!!pb !== !!pa) return pb > 0 ? 1 : -1;
      if (pa !== pb) return pb - pa;
      return (na?.order ?? 0) - (nb?.order ?? 0);
    });
  }
  return { nodes, children, changed };
}

/**
 * Open state for a tree that was just loaded (or re-pointed at another root):
 * every folder open, except the ones the user closed last time in this
 * workspace. Folders the app has never shown start open, so new content is
 * never hidden behind a remembered state that never mentioned it.
 */
function expandedFor(
  rootPath: string,
  nodes: Record<string, TreeNode>,
  ws: Workspace,
): Record<string, boolean> {
  const closed = readCollapsedFolders(localStorage, rootPath, nodes);
  const expanded: Record<string, boolean> = {};
  for (const n of ws.nodes) if (n.kind === "folder") expanded[n.id] = !closed.has(n.id);
  return expanded;
}

/**
 * Opens every folder above `id`, so a row that is about to become the selection
 * is actually on screen instead of hidden inside a folder that was left closed.
 */
function openedAbove(
  expanded: Record<string, boolean>,
  nodes: Record<string, TreeNode>,
  id: string | null,
): Record<string, boolean> {
  if (!id || !nodes[id]) return expanded;
  const next = { ...expanded };
  let cur: TreeNode | undefined = nodes[id];
  let guard = 0;
  while (cur?.parentId && guard++ < 64) {
    next[cur.parentId] = true;
    cur = nodes[cur.parentId];
  }
  return next;
}

/** A document the editor may show: not archived, not in the Trash. */
function isOpenable(nodes: Record<string, TreeNode>, node: TreeNode): boolean {
  return node.kind === "doc" && !node.completedAt && !isTrashed(nodes, node.id);
}

/**
 * What the editor should show after a tree was loaded (or re-pointed at another
 * root): the document that was open last time, as long as it still exists and
 * still lives in the live tree. Otherwise the first document, so an unreadable
 * memory — or a note that was deleted in the meantime — never lands the user on
 * an empty page with content right next to it.
 */
function selectionFor(
  ws: Workspace,
  nodes: Record<string, TreeNode>,
  remembered: string | null,
): string | null {
  const prev = remembered ? nodes[remembered] : undefined;
  if (prev && isOpenable(nodes, prev)) return prev.id;
  const first = ws.nodes.find((n) => isOpenable(nodes, n));
  return first?.id ?? null;
}

/**
 * Guards the create actions against a doubled click: the row is only appended
 * once the backend answered, so two rapid invocations both looked "unhandled"
 * and produced two documents.
 */
let createInFlight = false;

/** `requestRename` only works on a mounted sidebar, so make sure it is there. */
function revealForRename(id: string) {
  const { requestRename } = useWorkspace.getState();
  if (!useUi.getState().sidebarOpen) useUi.getState().setSidebarOpen(true);
  requestRename(id);
}

/**
 * Any path that opens a document also ensures its tab exists. The tab store is
 * intentionally unaware of the workspace tree, so this one-way call keeps the
 * dependency graph acyclic.
 */
function rememberTab(
  id: string | null,
  nodes: Record<string, TreeNode>,
  afterId: string | null = null,
) {
  if (!id || !useUi.getState().features.tabs) return;
  if (nodes[id]?.kind === "doc") useTabs.getState().open(id, afterId);
}

/** Hydrates the tab list for a freshly loaded workspace root. */
function loadTabs(rootPath: string, selectedId: string | null, nodes: Record<string, TreeNode>) {
  if (!useUi.getState().features.tabs) return;
  useTabs.getState().load(rootPath);
  const valid = new Set<string>();
  for (const node of Object.values(nodes)) {
    if (node.kind === "doc") valid.add(node.id);
  }
  useTabs.getState().prune(valid);
  rememberTab(selectedId, nodes);
}

/** The tree changed on another device; refresh instead of overwriting it. */
async function refreshAfterWorkspaceConflict() {
  try {
    const ws = await api.ensure();
    useWorkspace.getState().apply(ws);
    useUi.getState().notify(
      t("Workspace changed on another device. Refreshed; please try again."),
      { tone: "info" },
    );
  } catch (err) {
    useWorkspace.getState().setError(errorMessage(err));
  }
}

/** Handles a tree mutation error, refreshing on an optimistic-concurrency clash. */
async function reportTreeError(
  err: unknown,
  set: (partial: Partial<WorkspaceState>) => void,
) {
  if (errorCode(err) === "workspace_conflict") {
    await refreshAfterWorkspaceConflict();
    return;
  }
  set({ error: errorMessage(err) });
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  ready: false,
  rootPath: "",
  nodes: {},
  children: { [ROOT]: [] },
  selectedId: null,
  expanded: {},
  focusRequest: null,
  renameRequest: null,
  memory: EMPTY_SESSION,
  undoStack: [],
  redoStack: [],
  rev: 0,
  busy: false,
  error: null,
  fatal: null,

  init: async () => {
    try {
      set({ busy: true });
      // A remote session can only exist in this process after the user
      // connected from Sharing settings. Hydrate it before the first workspace
      // call so the typed API routes every workspace operation correctly.
      await api.remoteGetState();
      const [root, ws] = await Promise.all([api.root(), api.ensure(useUi.getState().locale)]);
      const { nodes, children } = indexWorkspace(ws, {});
      // the scene from the last run: which document was open and where the
      // sidebar was scrolled to (the folded folders have their own memory)
      const memory = readSession(localStorage, root);
      const selectedId = selectionFor(ws, nodes, memory.docId);
      const expanded = openedAbove(expandedFor(root, nodes, ws), nodes, selectedId);
      set({
        ready: true,
        busy: false,
        rootPath: root,
        nodes,
        children,
        expanded,
        selectedId,
        memory,
        undoStack: [],
        redoStack: [],
        rev: ws.rev,
        error: null,
        fatal: null,
      });
      loadTabs(root, selectedId, nodes);
    } catch (err) {
      if (errorCode(err) === "storage_unavailable") {
        set({ ready: true, busy: false, error: null, fatal: { code: "storage_unavailable", message: errorMessage(err) } });
      } else {
        set({ ready: true, busy: false, error: errorMessage(err) });
      }
    }
  },

  apply: (ws) => {
    const state = get();
    const { nodes, children, changed } = indexWorkspace(ws, state.nodes, state.children);
    const selectedId = state.selectedId;
    const nextSelected = selectedId && nodes[selectedId] ? selectedId : null;
    // An identical tree must not wake the sidebar (or the editor) up; the
    // revision still has to advance so the next undo snapshot is current.
    if (!changed && nextSelected === selectedId) {
      if (state.rev !== ws.rev) set({ rev: ws.rev });
      return;
    }
    set({ nodes, children, selectedId: nextSelected, rev: ws.rev });
  },

  adopt: (ws, root) => {
    const { nodes, children } = indexWorkspace(ws, {});
    // a storage switch brings its own scene: the memory is per root
    const memory = readSession(localStorage, root);
    const selectedId = selectionFor(ws, nodes, memory.docId);
    const expanded = openedAbove(expandedFor(root, nodes, ws), nodes, selectedId);
    set({
      ready: true,
      rootPath: root,
      nodes,
      children,
      expanded,
      selectedId,
      memory,
      undoStack: [],
      redoStack: [],
      rev: ws.rev,
      error: null,
      fatal: null,
    });
    loadTabs(root, selectedId, nodes);
  },

  setError: (error) => set({ error }),
  clearFatal: () => set({ fatal: null }),

  select: (id) => {
    set({ selectedId: id });
    rememberTab(id, get().nodes);
  },

  closeDoc: (id) => {
    useTabs.getState().close(id);
    if (get().selectedId === id) set({ selectedId: null });
  },

  reveal: (id) => {
    const { nodes, expanded } = get();
    set({ expanded: openedAbove(expanded, nodes, id), selectedId: id });
    rememberTab(id, nodes);
  },

  focusFolder: (id) => {
    const { nodes, expanded, focusRequest } = get();
    if (!nodes[id]) return;
    // open the folder itself and every ancestor, otherwise the row the sidebar
    // is about to scroll to could still be hidden inside a collapsed parent
    const next = { ...expanded };
    let cur: TreeNode | undefined = nodes[id];
    let guard = 0;
    while (cur && guard++ < 64) {
      if (cur.kind === "folder") next[cur.id] = true;
      cur = cur.parentId ? nodes[cur.parentId] : undefined;
    }
    // no selection change on purpose: the user is reading a document and only
    // asked where it lives, so the editor must not close
    set({
      expanded: next,
      focusRequest: { id, nonce: (focusRequest?.nonce ?? 0) + 1 },
    });
  },

  requestRename: (id) => {
    const { nodes, expanded, renameRequest } = get();
    if (!nodes[id]) return;
    // the row has to be on screen: a collapsed parent would swallow the edit
    const next = { ...expanded };
    let cur: TreeNode | undefined = nodes[id];
    let guard = 0;
    while (cur && guard++ < 64) {
      if (cur.parentId) next[cur.parentId] = true;
      cur = cur.parentId ? nodes[cur.parentId] : undefined;
    }
    set({
      expanded: next,
      renameRequest: { id, nonce: (renameRequest?.nonce ?? 0) + 1 },
    });
  },

  toggleExpand: (id) =>
    set((s) => ({ expanded: { ...s.expanded, [id]: !s.expanded[id] } })),

  /**
   * The sidebar reports its scroll offset on every scroll event; the value is
   * only kept in memory and written out by the subscriber below.
   */
  rememberTreeScroll: (top) => {
    const { memory } = get();
    const next = Math.max(0, Math.round(top));
    if (next === memory.treeScrollTop) return;
    set({ memory: { ...memory, treeScrollTop: next } });
  },

  rememberSection: (key, open) => {
    const { memory } = get();
    if (memory.sections[key] === open) return;
    set({ memory: { ...memory, sections: { ...memory.sections, [key]: open } } });
  },

  createDoc: async (parentId, tabAfterId = null) => {
    if (createInFlight) return null;
    createInFlight = true;
    const before = workspaceOf(get());
    try {
      // a stale selection (trashed / archived / system group) must not reach
      // the backend, which refuses those parents and used to fail silently
      const target = canHostChildren(get().nodes, parentId) ? parentId : null;
      const res = await api.createDoc(target, "");
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(res.workspace);
      if (target) set((s) => ({ expanded: { ...s.expanded, [target]: true } }));
      set({ selectedId: res.docId });
      rememberTab(res.docId, get().nodes, tabAfterId);
      revealForRename(res.docId);
      return res.docId;
    } catch (err) {
      await reportTreeError(err, set);
      return null;
    } finally {
      createInFlight = false;
    }
  },

  createFolder: async (parentId) => {
    if (createInFlight) return;
    createInFlight = true;
    const before = workspaceOf(get());
    try {
      const target = canHostChildren(get().nodes, parentId) ? parentId : null;
      const res = await api.createFolder(target, "New folder");
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(res.workspace);
      if (target) set((s) => ({ expanded: { ...s.expanded, [target]: true } }));
      revealForRename(res.folderId);
    } catch (err) {
      await reportTreeError(err, set);
    } finally {
      createInFlight = false;
    }
  },

  rename: async (id, name, strict) => {
    if (strict && !get().nodes[id]) throw new Error("Missing document");
    const node = get().nodes[id];
    if (!node) return;
    const clean = name.trim() || (node.kind === "doc" ? "Untitled" : "New folder");
    if (clean === node.name) return;
    const before = workspaceOf(get());
    // optimistic: the row should not flicker while the file write lands
    set((s) => ({ nodes: { ...s.nodes, [id]: { ...node, name: clean } } }));
    try {
      const ws =
        node.kind === "doc"
          ? await api.renameDoc(id, clean)
          : await api.renameFolder(id, clean);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
    } catch (err) {
      set((s) => ({ nodes: { ...s.nodes, [id]: node } }));
      await reportTreeError(err, set);
      if (strict) throw err;
    }
  },

  remove: async (id) => {
    const node = get().nodes[id];
    if (!node) return;
    const before = workspaceOf(get());
    try {
      const ws = node.kind === "doc" ? await api.deleteDoc(id) : await api.deleteFolder(id);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  setCompleted: async (id, completed) => {
    const before = workspaceOf(get());
    try {
      const ws = await api.setCompleted(id, completed);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  setPinned: async (id, pinned) => {
    const before = workspaceOf(get());
    try {
      const ws = await api.setPinned(id, pinned);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  expandAll: () =>
    set((s) => {
      const expanded = { ...s.expanded };
      for (const node of Object.values(s.nodes)) {
        if (node.kind === "folder" && !node.builtin) expanded[node.id] = true;
      }
      return { expanded };
    }),

  collapseAll: () =>
    set((s) => {
      const expanded = { ...s.expanded };
      for (const node of Object.values(s.nodes)) {
        if (node.kind === "folder" && !node.builtin) expanded[node.id] = false;
      }
      return { expanded };
    }),

  restore: async (id) => {
    const before = workspaceOf(get());
    try {
      const ws = await api.restoreNode(id);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  purge: async (id) => {
    try {
      const ws = await api.purgeNode(id);
      // the files are gone for good: an older snapshot must never resurrect a
      // node that no longer has a document behind it
      set({ undoStack: [], redoStack: [] });
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  emptyTrash: async () => {
    try {
      const ws = await api.emptyTrash();
      set({ undoStack: [], redoStack: [] });
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  move: async (id, parentId, index) => {
    const before = workspaceOf(get());
    try {
      const ws = await api.moveNode(id, parentId, index);
      set((s) => ({ undoStack: pushHistory(s.undoStack, before), redoStack: [] }));
      get().apply(ws);
      if (parentId) set((s) => ({ expanded: { ...s.expanded, [parentId]: true } }));
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  undo: async () => {
    const { undoStack, redoStack } = get();
    if (!undoStack.length) return;
    const target = undoStack[undoStack.length - 1];
    const current = workspaceOf(get());
    try {
      const ws = await api.restoreWorkspace(target);
      set({
        undoStack: undoStack.slice(0, -1),
        redoStack: [...redoStack, current].slice(-HISTORY_LIMIT),
      });
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },

  redo: async () => {
    const { undoStack, redoStack } = get();
    if (!redoStack.length) return;
    const target = redoStack[redoStack.length - 1];
    const current = workspaceOf(get());
    try {
      const ws = await api.restoreWorkspace(target);
      set({
        undoStack: [...undoStack, current].slice(-HISTORY_LIMIT),
        redoStack: redoStack.slice(0, -1),
      });
      get().apply(ws);
    } catch (err) {
      await reportTreeError(err, set);
    }
  },
}));

/**
 * Folder open/closed state is a view preference, so it is saved on every change
 * rather than on quit: localStorage writes a few bytes, and a toggle right
 * before closing the app must not be lost to a debounce timer. Anything before
 * the first successful load is ignored — there would be no tree to prune the
 * stored ids against yet.
 */
useWorkspace.subscribe((state, prev) => {
  if (state.expanded === prev.expanded) return;
  if (!state.ready || !state.rootPath) return;
  saveCollapsedFolders(localStorage, state.rootPath, state.nodes, state.expanded);
});

/**
 * Deleted / purged documents must not leave stale tabs behind. The tab store
 * keeps its own localStorage, so this subscription only prunes ids after the
 * tree actually changed; renames and ordinary edits cost one Set build at most.
 */
useWorkspace.subscribe((state, prev) => {
  if (!state.ready || !useUi.getState().features.tabs) return;
  if (state.rootPath !== useTabs.getState().rootPath) return;
  if (state.nodes === prev.nodes && state.rootPath === prev.rootPath) return;
  const valid = new Set<string>();
  for (const node of Object.values(state.nodes)) {
    if (node.kind === "doc") valid.add(node.id);
  }
  useTabs.getState().prune(valid);
});

/**
 * The rest of the scene — open document, sidebar offset, unfolded sections.
 *
 * Scrolling fires dozens of times a second, so the write is debounced; a click
 * on a document goes through the same timer (a switch is followed by a load,
 * not by quitting), and `pagehide` flushes whatever is still pending so the last
 * action of a session is never the one that gets lost.
 */
const SESSION_WRITE_MS = 250;
let sessionTimer: ReturnType<typeof setTimeout> | null = null;

/** Writes the pending scene. */
function flushSession() {
  if (sessionTimer === null) return;
  clearTimeout(sessionTimer);
  sessionTimer = null;
  const { ready, rootPath, memory } = useWorkspace.getState();
  if (!ready || !rootPath) return;
  writeSession(localStorage, rootPath, memory);
}

/**
 * The remembered document follows the *document*, not the last row clicked:
 * having browsed a folder must not replace the note the reader comes back to.
 */
useWorkspace.subscribe((state, prev) => {
  if (state.selectedId === prev.selectedId || !state.ready) return;
  const node = state.selectedId ? state.nodes[state.selectedId] : undefined;
  if (node?.kind !== "doc" || state.memory.docId === node.id) return;
  const recent = [node.id, ...(state.memory.recent ?? []).filter(id => id !== node.id)].slice(0, 12);
  useWorkspace.setState({ memory: { ...state.memory, docId: node.id, recent } });
});

useWorkspace.subscribe((state, prev) => {
  if (!state.ready || !state.rootPath) return;
  if (prev.rootPath && state.rootPath !== prev.rootPath) writeSession(localStorage, prev.rootPath, prev.memory);
  if (state.memory === prev.memory && state.selectedId === prev.selectedId) return;
  if (sessionTimer !== null) clearTimeout(sessionTimer);
  sessionTimer = setTimeout(flushSession, SESSION_WRITE_MS);
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushSession);
  window.addEventListener("beforeunload", flushSession);
}

export const selectChildren = (parentId: string | null) => (s: WorkspaceState) =>
  s.children[parentId ?? ROOT] ?? [];

/** True when the node or any ancestor sits in 回收站. */
export function isTrashed(nodes: Record<string, TreeNode>, id: string): boolean {
  let cur: TreeNode | undefined = nodes[id];
  let guard = 0;
  while (cur && guard++ < 128) {
    if (cur.trashedAt || cur.builtin === "trash") return true;
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return false;
}

/** True when every expandable folder is currently open. */
export function allFoldersExpanded(
  nodes: Record<string, TreeNode>,
  expanded: Record<string, boolean>,
): boolean {
  const folders = Object.values(nodes).filter((n) => n.kind === "folder" && !n.builtin);
  return folders.length > 0 && folders.every((n) => expanded[n.id]);
}

/**
 * Folders from the workspace root down to `id`'s parent, root first — the
 * chain a breadcrumb renders. System folders (回收站 / 已归档) are included so
 * a trashed document still shows where it sits.
 */
export function ancestorFolders(
  nodes: Record<string, TreeNode>,
  id: string,
): TreeNode[] {
  const chain: TreeNode[] = [];
  let cur = nodes[id];
  let guard = 0;
  while (cur?.parentId && guard++ < 64) {
    const parent = nodes[cur.parentId];
    if (!parent) break;
    chain.push(parent);
    cur = parent;
  }
  return chain.reverse();
}

/** True when `ancestorId` is on the node's parent chain (or is the node). */
export function hasAncestor(
  nodes: Record<string, TreeNode>,
  id: string,
  ancestorId: string,
): boolean {
  let cur: TreeNode | undefined = nodes[id];
  let guard = 0;
  while (cur && guard++ < 128) {
    if (cur.id === ancestorId) return true;
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return false;
}

/** Flattened, visible rows for the sidebar (folders collapsed are skipped,
 * system folders are rendered in their own section). */
export interface FlatRow {
  id: string;
  depth: number;
  node: TreeNode;
}

export function flattenTree(
  nodes: Record<string, TreeNode>,
  children: Record<string, string[]>,
  expanded: Record<string, boolean>,
): FlatRow[] {
  const rows: FlatRow[] = [];
  const walk = (parentId: string, depth: number) => {
    for (const id of children[parentId] ?? []) {
      const node = nodes[id];
      if (!node || node.builtin) continue;
      rows.push({ id, depth, node });
      if (node.kind === "folder" && expanded[id]) walk(id, depth + 1);
    }
  };
  walk(ROOT, 0);
  return rows;
}

/** Fully expanded rows below a system folder (回收站 / 已归档). */
export function flattenAll(
  nodes: Record<string, TreeNode>,
  children: Record<string, string[]>,
  rootId: string,
): FlatRow[] {
  const rows: FlatRow[] = [];
  const walk = (parentId: string, depth: number) => {
    for (const id of children[parentId] ?? []) {
      const node = nodes[id];
      if (!node) continue;
      rows.push({ id, depth, node });
      if (node.kind === "folder") walk(id, depth + 1);
    }
  };
  walk(rootId, 0);
  return rows;
}

/** Number of documents below a system folder. */
export function countDocs(
  nodes: Record<string, TreeNode>,
  children: Record<string, string[]>,
  rootId: string,
): number {
  return sectionTree(nodes, children, rootId).docs;
}

/**
 * Fully expanded rows below a system folder plus its document count.
 *
 * The badge and the list are always needed together, so they come from one
 * walk: counting used to build every `FlatRow` again only to filter it.
 */
export function sectionTree(
  nodes: Record<string, TreeNode>,
  children: Record<string, string[]>,
  rootId: string,
): { rows: FlatRow[]; docs: number } {
  const rows: FlatRow[] = [];
  let docs = 0;
  const walk = (parentId: string, depth: number) => {
    for (const id of children[parentId] ?? []) {
      const node = nodes[id];
      if (!node) continue;
      rows.push({ id, depth, node });
      if (node.kind === "folder") walk(id, depth + 1);
      else docs += 1;
    }
  };
  walk(rootId, 0);
  return { rows, docs };
}