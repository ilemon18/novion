import { useReadingPosition } from "./use-reading-position";
import { HistoryButtons } from "../HistoryButtons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import {
  ArrowUpRight,
  ChevronRight,
  Link2,
  ListTree,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pin,
  PinOff,
  RotateCcw,
} from "lucide-react";
import { api, matchesWorkspaceRoute, errorCode, errorMessage, type Backlink, type SearchHit } from "@/lib/tauri";
import { saveQueue, documentKey } from "@/lib/save-scheduler";
import { clearActiveEditor, setActiveEditor } from "@/lib/editor-registry";
import { emitDocSaved, onDocChanged } from "./doc-events";
import { decideExternalChange, sameBody } from "@/lib/external-change";
import { ancestorFolders, isTrashed, useWorkspace } from "@/store/workspace";
import { useRemote } from "@/store/remote";
import { useComments } from "@/store/comments";
import { useUi } from "@/store/ui";
import { useT } from "@/i18n";
import { RemoteBadge } from "@/components/RemoteBadge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatShortcut } from "@/lib/platform";
import { absolutizeContent, prepareSnapshot, serializeContent } from "./doc-content";
import { caretPointInRect } from "./doc-focus";
import { DocActionButton } from "./DocAction";
import { DocEditor, type OutlineItem } from "./DocEditor";
import { DocMenu } from "./DocMenu";
import { CommentsPanel } from "./CommentsPanel";
import { DocOutline } from "./DocOutline";
import { DocRecovery } from "./DocRecovery";
import { DocTitle } from "./DocTitle";
import { FindBar } from "./FindBar";
import { SaveIndicator } from "./SaveIndicator";
import { UpdateButton } from "./UpdateButton";
import { VersionHistoryDialog } from "./VersionHistoryDialog";

const EMPTY_DOC = { type: "doc", content: [{ type: "paragraph" }] };
/** how often the open document is checked for changes made outside the app */
const STAMP_POLL_MS = 6000;
/** shared workspaces refresh faster; this is still polling, not live sync */
const SHARED_STAMP_POLL_MS = 2000;

function isConflict(err: unknown): boolean {
  return errorCode(err) === "doc_conflict";
}

function isDeleted(err: unknown): boolean {
  return errorCode(err) === "doc_deleted";
}

type Banner =
  | { kind: "conflict" }
  | { kind: "external" }
  | { kind: "deleted" | "unavailable" }
  | null;

/** Surfaces that own their own click/focus handling. A blank-page click must
 *  never steal focus from a control, an open menu, or the editable itself. */
const BLANK_CLICK_SKIP = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "label",
  "[contenteditable='true']",
  ".tiptap",
  ".ProseMirror",
  "[role='menu']",
  "[role='listbox']",
  "[role='menuitem']",
  "[role='option']",
  "[role='dialog']",
  "[data-no-focus]",
].join(",");

export default function DocView({ docId, active = true, visible = active }: { docId: string; active?: boolean; visible?: boolean }) {
  const t = useT();
  const rootPath = useWorkspace((s) => s.rootPath);
  const node = useWorkspace((s) => s.nodes[docId]);
  const nodeName = node?.name ?? "";
  /** `nodes` keeps its reference until the tree actually changes, so the crumb
   *  chain is only rebuilt for a rename / move instead of on every keystroke */
  const nodes = useWorkspace((s) => s.nodes);
  const crumbs = useMemo(() => ancestorFolders(nodes, docId), [nodes, docId]);
  const focusFolder = useWorkspace((s) => s.focusFolder);
  const rename = useWorkspace((s) => s.rename);
  const setError = useWorkspace((s) => s.setError);
  const restore = useWorkspace((s) => s.restore);
  const setPinned = useWorkspace((s) => s.setPinned);
  const pinned = !!node?.pinnedAt;
  const trashed = useWorkspace((s) => isTrashed(s.nodes, docId));
  const completed = useWorkspace((s) => !!s.nodes[docId]?.completedAt);
  const notify = useUi((s) => s.notify);
  const findOpen = useUi((s) => s.findOpen);
  const setFindOpen = useUi((s) => s.setFindOpen);
  const findSeed = useUi((s) => s.findSeed);
  const setFindSeed = useUi((s) => s.setFindSeed);
  const setSidebarOpen = useUi((s) => s.setSidebarOpen);
  const sharedMode = useRemote((s) => !!s.status?.connected || !!s.share?.running);


  /**
   * `loaded` is keyed by docId on purpose: the editor must only mount once the
   * payload belonging to *this* document has arrived. Mounting earlier makes
   * TipTap keep the previous document's content (its `useEditor` deps are []).
   */
  const [loaded, setLoaded] = useState<{ docId: string; content: unknown } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Set when this file was deleted/corrupt: no autosave may run until resolved. */
  const blockedRef = useRef(false);
  /** Set while a real conflict banner is up: autosave stays paused until the
   *  user picks a version, so retries cannot loop on the same base stamp. */
  const conflictRef = useRef(false);
  const [title, setTitle] = useState(nodeName);
  /** bumped after a history restore so the whole editor is rebuilt */
  const [revision, setRevision] = useState(0);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [editor, setEditor] = useState<TiptapEditor | null>(null);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [banner, setBanner] = useState<Banner>(null);
  const outlineOpen = useUi((s) => s.outlineOpen);
  const setOutlineOpen = useUi((s) => s.setOutlineOpen);
  const focusMode = useUi((s) => s.focusMode);
  const setFocusMode = useUi((s) => s.setFocusMode);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const comments = useComments((s) => s.items);
  const loadComments = useComments((s) => s.load);
  const unresolvedComments = comments.filter((comment) => !comment.resolved).length;
  const remoteConnected = useRemote((s) => !!s.status?.connected);

  // Load once per document so the header badge is right even when the panel
  // has never been opened.
  useEffect(() => {
    // a warm background tab must not replace the active document's thread
    if (!active) return;
    void loadComments(docId);
  }, [active, docId, loadComments]);

  // A shared workspace can be edited from the other computer; while the panel
  // is open, refresh quietly so new comments appear without a manual reload.
  useEffect(() => {
    if (!active || !commentsOpen || !remoteConnected) return;
    const timer = window.setInterval(() => void loadComments(docId, true), 5000);
    return () => window.clearInterval(timer);
  }, [active, commentsOpen, remoteConnected, docId, loadComments]);

  // Esc leaves focus mode, but only when it is not already closing a dialog,
  // the find bar, a menu or a confirm prompt.
  useEffect(() => {
    if (!focusMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const ui = useUi.getState();
      if (
        ui.findOpen ||
        ui.searchOpen ||
        ui.commandOpen ||
        ui.quickOpen ||
        ui.settingsOpen ||
        ui.confirm.open ||
        ui.historyDocId
      ) {
        return;
      }
      ui.setFocusMode(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusMode]);
  const features = useUi((s) => s.features);
  const featuresRev = useUi((s) => s.featuresRev);
  const outlineVisible = features.outline && outlineOpen;
  const scrollRef = useRef<HTMLDivElement>(null);
  const sidebarOpen = useUi(s => s.sidebarOpen);
  useReadingPosition(scrollRef, editor, visible, rootPath, docId);
  /** the body block: blank clicks at or below this point focus the editor */
  const bodyRef = useRef<HTMLDivElement>(null);

  const titleRef = useRef(nodeName);
  const rootRef = useRef(rootPath);
  rootRef.current = rootPath;
  const titleInputRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<TiptapEditor | null>(null);

  /** number of rename writes on the wire (the timer has already fired) */
  const renameInFlightRef = useRef(0);
  /** last content the editor handed over, for "keep mine" after a conflict */
  const snapshotRef = useRef<unknown>(null);
  /** the file this client is looking at; `0` = never loaded */
  const stampRef = useRef<{ mtimeMs: number; len: number; digest?: string }>({
    mtimeMs: 0,
    len: 0,
  });
  const docKey = documentKey(rootPath, docId);
  const titleKey = docKey + ":title";

  /**
   * The page around the editor is part of the document too: clicking below the
   * last line, in the side gutters, or in the 18vh bottom padding should put
   * the caret where the click points instead of forcing a click on a line.
   * Interactive surfaces and the header keep their native behavior.
   */
  const focusFromBlank = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!active || event.button !== 0) return;

      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest(BLANK_CLICK_SKIP)) return;

      const body = bodyRef.current;
      if (!body) return;
      // title, action row and banners stay untouched
      if (event.clientY < body.getBoundingClientRect().top) return;

      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;

      // never swallow a scrollbar drag (classic scrollbars / stable gutter)
      const pane = scrollRef.current;
      if (pane) {
        const paneRect = pane.getBoundingClientRect();
        if (event.clientX - paneRect.left >= pane.clientWidth) return;
      }

      event.preventDefault();
      const point = caretPointInRect(
        event.clientX,
        event.clientY,
        ed.view.dom.getBoundingClientRect(),
      );
      const pos = ed.view.posAtCoords(point)?.pos;
      if (typeof pos === "number") {
        ed.chain().focus(pos).run();
      } else {
        ed.chain().focus("end").run();
      }
    },
    [active],
  );

  /**
   * Feature toggles change the editor's extension options, and `useEditor`
   * cannot rebuild those in place. Flush the pending save first, then bump
   * `revision`: the load effect re-reads the body from disk, so the rebuilt
   * editor starts from what is on screen instead of the payload from mount.
   */
  const lastFeaturesRev = useRef(featuresRev);
  useEffect(() => {
    if (lastFeaturesRev.current === featuresRev) return;
    lastFeaturesRev.current = featuresRev;
    void saveQueue.flush(docKey).then(() => {
      if (saveQueue.details(docKey).draft) return;
      // TipTap must tear itself down while its DOM is still attached. Letting
      // React remove the container first makes ProseMirror call
      // `parentNode.removeChild()` on an already-detached node, which WebKit
      // reports as "The object can not be found here".
      editorRef.current?.destroy();
      // null first: the editor must not mount with the payload from mount time
      // while the fresh read is still in flight
      setLoaded(null);
      setRevision((value) => value + 1);
      // don't leave the outline panel holding a destroyed editor
      clearActiveEditor(editorRef.current);
      setEditor(null);
    });
  }, [featuresRev, docKey]);

  /**
   * Snapshot the payload so a late flush can never write into another document.
   * The editor hands over an immutable ProseMirror node; it is only turned into
   * JSON here, inside the debounced run, instead of on every keystroke.
   */
  const schedule = useCallback(
    (snapshot: unknown) => {
      // Keep the latest buffer even while a deleted/corrupt banner is showing:
      // "Save as new note" must save what the user just typed.
      snapshotRef.current = snapshot;
      if (blockedRef.current || conflictRef.current) {
        saveQueue.pause(docKey, snapshot);
        return;
      }
      saveQueue.schedule(docKey, async () => {
        if (!matchesWorkspaceRoute(rootPath) || rootPath !== useWorkspace.getState().rootPath) throw new Error("Workspace changed");
        // Read these at flush time, not at schedule time: a rename or an
        // earlier save may have moved the file during the debounce window.
        const base = stampRef.current;
        const titleSnapshot = titleRef.current;
        try {
          const saved = await api.saveDoc(
            docId,
            titleSnapshot.trim() || "Untitled",
            prepareSnapshot(snapshot, rootRef.current),
            base.mtimeMs,
            base.len,
            base.digest,
          );
          // keep the stamp in sync so our own write is never read as an
          // external change by the poll below
          stampRef.current = {
            mtimeMs: saved.mtimeMs,
            len: saved.len,
            digest: saved.digest,
          };
          emitDocSaved(docId);
          setBanner(null);
        } catch (err) {
          if (isDeleted(err)) {
            blockedRef.current = true;
            saveQueue.pause(docKey, snapshotRef.current);
            setBanner({ kind: "deleted" });
          } else if (errorCode(err) === "doc_corrupt") {
            blockedRef.current = true;
            saveQueue.pause(docKey, snapshotRef.current);
            setBanner({ kind: "unavailable" });
          } else if (isConflict(err)) {
            conflictRef.current = true;
            saveQueue.pause(docKey, snapshotRef.current);
            setBanner({ kind: "conflict" });
          }
          throw err;
        }
      }, snapshot);
    },
    [docId, docKey, rootPath],
  );

  /**
   * The rename also rewrites the document file (its title is mirrored there),
   * so the local stamp has to be refreshed: otherwise the external-change poll
   * would report the app's own write as somebody else's edit.
   */
  const refreshStamp = useCallback(async () => {
    try {
      const stamp = await api.docStamp(docId);
      if (stamp.exists && (!stampRef.current.digest || stamp.digest === stampRef.current.digest)) {
        stampRef.current = {
          mtimeMs: stamp.mtimeMs,
          len: stamp.len,
          digest: stamp.digest ?? undefined,
        };
      }
    } catch {
      /* the next save or poll will resync */
    }
  }, [docId]);

  /**
   * Rename writes the title into the document file too, so the poll must not
   * mistake that write for a remote edit while the timer has already fired but
   * the promise is still in flight.
   */
  const commitRename = useCallback(
    async (value: string) => {
      if (blockedRef.current) return;
      renameInFlightRef.current += 1;
      try {
        await rename(docId, value, true);
        await refreshStamp();
      } finally {
        renameInFlightRef.current -= 1;
      }
    },
    [docId, refreshStamp, rename],
  );

  const flushRename = useCallback(() => {
    void saveQueue.flush(titleKey);
  }, [titleKey]);

  /** Reloads the body from disk, discarding the editor's in-memory copy. */
  const reloadFromDisk = useCallback(() => {
    saveQueue.cancel(docKey);
    snapshotRef.current = null;
    blockedRef.current = false;
    conflictRef.current = false;
    setLoadError(null);
    setBanner(null);
    setOutline([]);
    clearActiveEditor(editorRef.current);
    setEditor(null);
    setLoaded(null);
    setRevision((value) => value + 1);
  }, [docKey]);

  useEffect(
    () =>
      onDocChanged((changedId) => {
        if (changedId === docId && !saveQueue.details(docKey).draft) reloadFromDisk();
      }),
    [docId, reloadFromDisk],
  );

  // load the document on demand, then hand the editor its own payload
  useEffect(() => {
    if (!rootPath) return;
    let alive = true;
    (async () => {
      try {
        blockedRef.current = false;
        conflictRef.current = false;
        setLoadError(null);
        const { doc, stamp } = await api.readDocSnapshot(docId);
        if (!alive) return;
        stampRef.current = {
          mtimeMs: stamp.mtimeMs,
          len: stamp.len,
          digest: stamp.digest ?? undefined,
        };
        setBanner(null);
        const wsNode = useWorkspace.getState().nodes[docId];
        const name = (saveQueue.details(titleKey).draft as string | undefined) ?? wsNode?.name ?? doc.title ?? "";
        titleRef.current = name;
        setTitle(name);
        const draft = saveQueue.details(docKey).draft;
        if (draft) {
          snapshotRef.current = draft;
          conflictRef.current = true;
          saveQueue.pause(docKey, draft);
          setBanner({ kind: "conflict" });
        }
        setLoaded({ docId, content: draft ? serializeContent(draft) : absolutizeContent(doc.content ?? EMPTY_DOC, rootPath) });
        // No auto-focus here: a freshly created note is named in the sidebar
        // (see `requestRename` in the workspace store). Grabbing the title on
        // mount used to fight that inline field — it only won when the click
        // had landed on the document body, which read as "sometimes it works".
      } catch (err) {
        if (!alive) return;
        const retained = saveQueue.details(docKey).draft;
        if (retained) {
          blockedRef.current = true;
          snapshotRef.current = retained;
          setBanner({ kind: "unavailable" });
          saveQueue.pause(docKey, retained);
          setLoaded({ docId, content: serializeContent(retained) });
          return;
        }
        blockedRef.current = true;
        setLoaded(null);
        setLoadError(errorMessage(err));
      }
    })();
    return () => {
      alive = false;
      // A node removed from the tree (deleted on another device) must not have
      // its pending body written back as an orphan file.
      if (!useWorkspace.getState().nodes[docId]) {
        const draft = saveQueue.details(docKey).draft;
        if (draft) saveQueue.pause(docKey, draft);
        else saveQueue.cancel(docKey);
      } else {
        // persist the outgoing document before it loses the editor; `release`
        // keeps a newer view of the same doc from losing its queued write
        void saveQueue.release(docKey);
      }
    };
  }, [docId, docKey, rootPath, revision]);

  useEffect(() => () => { void saveQueue.release(titleKey); }, [titleKey]);

  // sidebar renames should reach an open document
  useEffect(() => {
    if (saveQueue.details(titleKey).draft !== undefined || document.activeElement === titleInputRef.current) return;
    if (nodeName !== titleRef.current) {
      titleRef.current = nodeName;
      setTitle(nodeName);
    }
  }, [nodeName]);

  useEffect(() => {
    const onBlur = () => { flushRename(); void saveQueue.flush(docKey); };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [docKey, flushRename]);

  /**
   * Watches the file for changes made outside this editor — another Mac through
   * iCloud, a restore, a hand edit, or a shared client. A clean document in a
   * shared workspace reloads in place; everything else keeps the explicit
   * banner or waits for the save/conflict path.
   */
  useEffect(() => {
    if (!visible || loaded?.docId !== docId) return;
    let alive = true;
    const tick = async () => {
      try {
        const stamp = await api.docStamp(docId);
        if (!alive) return;
        if (!stamp.exists) {
          if (stampRef.current.mtimeMs > 0) {
            blockedRef.current = true;
            if (saveQueue.details(docKey).draft) saveQueue.pause(docKey, snapshotRef.current);
            setBanner({ kind: "deleted" });
          }
          return;
        }
        const sameStamp =
          stamp.mtimeMs === stampRef.current.mtimeMs && stamp.len === stampRef.current.len;
        const bodyChangedAtSameStamp =
          sameStamp &&
          !!stamp.digest &&
          !!stampRef.current.digest &&
          stamp.digest !== stampRef.current.digest;
        if (sameStamp && !bodyChangedAtSameStamp) {
          if (stamp.digest && !stampRef.current.digest) {
            stampRef.current = { ...stampRef.current, digest: stamp.digest };
          }
          setBanner((current) => (current?.kind === "external" ? null : current));
          return;
        }
        // A touch, a title mirror or an identical rewrite changes the stamp but
        // not the body. Adopt the new stamp silently instead of asking the user
        // to choose between two identical versions.
        if (!sameStamp && sameBody(stamp, stampRef.current)) {
          stampRef.current = {
            mtimeMs: stamp.mtimeMs,
            len: stamp.len,
            digest: stamp.digest ?? undefined,
          };
          setBanner((current) => (current?.kind === "external" ? null : current));
          return;
        }
        // While the conflict banner is up the buffer is paused on purpose;
        // reloading here would discard exactly the edits the user is deciding
        // whether to keep.
        if (conflictRef.current) return;
        const action = decideExternalChange({
          shared: sharedMode,
          saveStatus: saveQueue.status(docKey),
          titleEditing: document.activeElement === titleInputRef.current,
          renamePending: saveQueue.details(titleKey).draft !== undefined || renameInFlightRef.current > 0,
        });
        if (action === "reload") {
          reloadFromDisk();
        } else if (action === "banner") {
          setBanner((current) => (current?.kind === "conflict" ? current : { kind: "external" }));
        }
      } catch {
        /* a transient stat failure is not worth a banner */
      }
    };
    // Check once on activation, then keep polling only while visible.
    void tick();
    const timer = window.setInterval(
      () => void tick(),
      sharedMode ? SHARED_STAMP_POLL_MS : STAMP_POLL_MS,
    );
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [visible, docId, docKey, loaded?.docId, reloadFromDisk, sharedMode]);

  // a global search hit asks the visible document to open find on its term
  useEffect(() => {
    if (!active || !findSeed) return;
    setFindOpen(true);
  }, [active, findSeed, setFindOpen]);

  // Only the visible tab owns the single active-editor slot. Hidden warm tabs
  // keep their ProseMirror instance but must not receive palette commands.
  useEffect(() => {
    if (!active || !editor) return;
    setActiveEditor(editor);
    return () => clearActiveEditor(editor);
  }, [active, editor]);

  // backlinks are computed from the other documents, so they only change when
  // this document is (re)opened or the workspace around it changes
  useEffect(() => {
    if (!active || loaded?.docId !== docId) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void api
        .backlinks(docId)
        .then((list) => {
          if (alive) setBacklinks(list);
        })
        .catch(() => {
          if (alive) setBacklinks([]);
        });
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, docId, loaded?.docId, revision]);

  const onTitleChange = (value: string) => {
    if (blockedRef.current || titleRef.current === value) return;
    setTitle(value);
    titleRef.current = value;
    saveQueue.schedule(titleKey, async () => {
      if (!matchesWorkspaceRoute(rootPath) || rootPath !== useWorkspace.getState().rootPath || blockedRef.current) throw new Error("Workspace changed");
      await commitRename(value);
    }, value);
  };

  const keepMine = useCallback(async () => {
    const snapshot = snapshotRef.current;
    if (snapshot) {
      conflictRef.current = true;
      saveQueue.pause(docKey, snapshot);
    }
    setBanner(null);
    if (!snapshot) {
      reloadFromDisk();
      return;
    }
    try {
      if (!matchesWorkspaceRoute(rootPath) || rootPath !== useWorkspace.getState().rootPath) throw new Error("Workspace changed");
      const saved = await api.saveDoc(
        docId,
        titleRef.current.trim() || "Untitled",
        prepareSnapshot(snapshot, rootRef.current),
        undefined,
        undefined,
        undefined,
        true,
      );
      // A second edit during the forced write still belongs to the user.
      const latest = saveQueue.details(docKey).draft;
      if (latest && latest !== snapshot) {
        setBanner({ kind: "conflict" });
        return;
      }
      saveQueue.cancel(docKey);
      conflictRef.current = false;
      stampRef.current = {
        mtimeMs: saved.mtimeMs,
        len: saved.len,
        digest: saved.digest,
      };
      emitDocSaved(docId);
      notify(t("Overwrote the file on disk with the local version"), { tone: "success" });
    } catch (err) {
      if (isDeleted(err)) {
        blockedRef.current = true;
        setBanner({ kind: "deleted" });
      } else if (errorCode(err) === "doc_corrupt") {
        blockedRef.current = true;
        setBanner({ kind: "unavailable" });
      } else {
        // The banner was cleared optimistically; put it back unless the save
        // actually resolved the conflict, otherwise autosave stays paused with
        // no visible way to resume.
        conflictRef.current = true;
        setBanner({ kind: "conflict" });
      }
      setError(errorMessage(err));
    }
  }, [docId, docKey, rootPath, titleKey, notify, reloadFromDisk, setError, t]);

  const keepBoth = useCallback(async () => {
    const snapshot = snapshotRef.current;
    if (snapshot) {
      conflictRef.current = true;
      saveQueue.pause(docKey, snapshot);
    }
    setBanner(null);
    if (!snapshot) {
      if (useWorkspace.getState().nodes[docId] && !blockedRef.current) reloadFromDisk();
      else useWorkspace.getState().closeDoc(docId);
      return;
    }
    try {
      const suffix = `（${t("(local copy)")}）`;
      const originalTitle = titleRef.current;
      const name = (originalTitle.trim() || "Untitled").slice(0, 150);
      if (!matchesWorkspaceRoute(rootPath) || rootPath !== useWorkspace.getState().rootPath) throw new Error("Workspace changed");
      const res = await api.duplicateDoc(
        docId,
        `${name}${suffix}`,
        prepareSnapshot(snapshot, rootRef.current),
      );
      useWorkspace.getState().apply(res.workspace);
      if (saveQueue.details(docKey).draft !== snapshot || titleRef.current !== originalTitle) {
        setBanner({ kind: "conflict" });
        return;
      }
      saveQueue.cancel(docKey);
      saveQueue.cancel(titleKey);
      conflictRef.current = false;
      notify(
        t("Local edits saved as “{name}”", { name: `${name}${t("(local copy)")}` }),
        { tone: "success" },
      );
      if (useWorkspace.getState().nodes[docId] && !blockedRef.current) reloadFromDisk();
      else useWorkspace.getState().closeDoc(docId);
    } catch (err) {
      if (isDeleted(err)) {
        blockedRef.current = true;
        setBanner({ kind: "deleted" });
      } else {
        conflictRef.current = true;
        setBanner({ kind: "conflict" });
      }
      setError(errorMessage(err));
    }
  }, [docId, docKey, rootPath, titleKey, notify, reloadFromDisk, setError, t]);

  if (!node) return null;

  if (loadError) {
    return (
      <DocRecovery
        docId={docId}
        message={loadError}
        onRetry={reloadFromDisk}
        onRestored={reloadFromDisk}
      />
    );
  }

  const isLoaded = loaded?.docId === docId;

  return (
    <div className="flex h-full min-w-0 flex-1">
      <div
        className={cn(
          "relative flex min-w-0 flex-1 flex-col",
          (commentsOpen || outlineVisible) && "[--agent-space:0px]",
        )}
      >
        {active && findOpen && (
          <FindBar
            key={findSeed ?? "manual"}
            editor={editor}
            initialQuery={findSeed ?? ""}
            onClose={() => {
              setFindOpen(false);
              setFindSeed(null);
            }}
          />
        )}
        {/* The document path and save state share one fixed-height strip. The
            breadcrumb can be clicked without starting a window drag, while the
            empty parts of the strip remain draggable. */}
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 z-30 flex h-[42px] min-w-0 items-center gap-3 border-b border-border/50 bg-background pl-5",
            active && findOpen
              ? "pr-[calc(340px+var(--agent-space,0px))]"
              : "pr-[calc(1.25rem+var(--agent-space,0px))]",
            focusMode && "hidden",
          )}
        >
          <nav
            aria-label={t("Breadcrumb")}
            className="pointer-events-auto flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-[11.5px] text-muted-foreground"
            data-no-window-drag
          >
            {!sidebarOpen && <div className="ml-24"><HistoryButtons /></div>}
            <span className="shrink-0 opacity-80">Novion</span>
            {crumbs.map((crumb) => (
              <span key={crumb.id} className="flex min-w-0 items-center gap-1">
                <ChevronRight className="size-3.5 shrink-0 opacity-50" />
                {crumb.builtin ? (
                  // system folders live in their own sidebar section, so
                  // they are part of the path but not a jump target
                  <span className="truncate opacity-80">
                    {crumb.name || t("Untitled")}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      // the jump is pointless with the rail collapsed
                      setSidebarOpen(true);
                      focusFolder(crumb.id);
                    }}
                    title={t("Reveal “{name}” in the sidebar", {
                      name: crumb.name || t("Untitled"),
                    })}
                    className="-mx-1 min-w-0 truncate rounded px-1 py-0.5 opacity-80 outline-none transition-colors hover:bg-sidebar-hover hover:text-foreground hover:opacity-100 focus-visible:bg-sidebar-hover"
                  >
                    {crumb.name || t("Untitled")}
                  </button>
                )}
              </span>
            ))}
            {pinned && (
              <>
                <ChevronRight className="size-3.5 shrink-0 opacity-50" />
                <Pin className="size-3.5 shrink-0 rotate-45 text-brand" strokeWidth={2} />
              </>
            )}
          </nav>

          {!findOpen && (
            <div className="flex shrink-0 items-center gap-3">
              <RemoteBadge />
              <UpdateButton />
              <SaveIndicator saveKey={docKey} onCopy={() => void keepBoth()} />
            </div>
          )}
        </div>
        {focusMode && (
          <div className="absolute right-3 top-2 z-40" data-no-window-drag>
            <Tooltip>
              <TooltipTrigger asChild>
                <DocActionButton
                  onClick={() => setFocusMode(false)}
                  aria-label={t("Exit focus mode")}
                  className="border border-border/70 bg-popover/90 shadow-sm backdrop-blur"
                >
                  <Minimize2 className="size-4.5" strokeWidth={1.7} />
                </DocActionButton>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("Exit focus mode")} esc</TooltipContent>
            </Tooltip>
          </div>
        )}
        <div
          ref={scrollRef}
          data-no-window-drag
          className="doc-scroll scroller scroll-pane flex-1"
        >
          <div className="min-h-full w-full" onMouseDown={focusFromBlank}>
            <div
              className={cn(
                "mx-auto w-full px-[clamp(16px,3vw,36px)] pb-[18vh]",
                focusMode ? "reading-mode max-w-[720px] pt-12" : "max-w-[860px] pt-14",
                active && findOpen && "pt-24",
              )}
            >
              {(trashed || completed) && (
                <div className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-[12.5px] text-muted-foreground">
                  <span className="min-w-0 flex-1 leading-relaxed">
                    {trashed
                      ? t("This document is in the trash. Restoring returns it to its original location.")
                      : t("This document is archived.")}
                  </span>
                  <Button size="sm" variant="outline" onClick={() => void restore(docId)}>
                    <RotateCcw className="size-4" />
                    {t("Restore")}
                  </Button>
                </div>
              )}

              {banner && (
                <div
                  className={cn(
                    "mb-4 rounded-lg border px-3 py-2.5",
                    banner.kind === "external"
                      ? "border-border bg-muted/50"
                      : "border-warning/40 bg-warning/10",
                  )}
                >
                  <div className="text-[12.5px] font-medium">
                    {banner.kind === "conflict"
                      ? t("The file on disk was changed on another device")
                      : banner.kind === "unavailable" ? t("Unable to read the original note")
                      : banner.kind === "deleted"
                        ? t("This note was deleted on another device")
                        : t("The file on disk has been updated")}
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                    {banner.kind === "conflict"
                      ? t("Autosave is paused. Choose which version to keep.")
                      : banner.kind === "unavailable" ? t("Unsaved changes")
                      : banner.kind === "deleted"
                        ? t(
                            "Autosave is paused so the note is not recreated. Save your edits as a new note or discard them.",
                          )
                        : t("Reloading discards unsaved edits.")}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {banner.kind === "conflict" ? (
                      <>
                        <Button size="sm" variant="default" onClick={() => void keepMine()}>
                          {t("Keep my version")}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void keepBoth()}>
                          {t("Keep both")}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={reloadFromDisk}>
                          {t("Use the version on disk")}
                        </Button>
                      </>
                    ) : banner.kind === "deleted" || banner.kind === "unavailable" ? (
                      <>
                        <Button size="sm" variant="default" onClick={() => void keepBoth()}>
                          {t("Save as new note")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => { saveQueue.cancel(docKey); saveQueue.cancel(titleKey); useWorkspace.getState().closeDoc(docId); }}
                        >
                          {t("Discard")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button size="sm" variant="default" onClick={reloadFromDisk}>
                          {t("Reload")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setBanner(null)}
                        >
                          {t("Later")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="mb-3 flex items-center justify-end gap-1 text-[11.5px] text-muted-foreground">
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
                  {!trashed && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <DocActionButton
                          onClick={() => void setPinned(docId, !pinned)}
                          aria-label={pinned ? t("Unpin") : t("Pin")}
                        >
                          {pinned ? (
                            <PinOff className="size-4.5" strokeWidth={1.7} />
                          ) : (
                            <Pin className="size-4.5" strokeWidth={1.7} />
                          )}
                        </DocActionButton>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {pinned ? t("Unpin") : t("Pin")}
                      </TooltipContent>
                    </Tooltip>
                  )}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <DocActionButton
                        onClick={() => setFocusMode(!focusMode)}
                        active={focusMode}
                        aria-label={focusMode ? t("Exit focus mode") : t("Focus mode")}
                        aria-pressed={focusMode}
                      >
                        {focusMode ? (
                          <Minimize2 className="size-4.5" strokeWidth={1.7} />
                        ) : (
                          <Maximize2 className="size-4.5" strokeWidth={1.7} />
                        )}
                      </DocActionButton>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {focusMode
                        ? t("Exit focus mode")
                        : t("Focus mode")}
                      {" "}
                      {formatShortcut("⌘⇧F")}
                    </TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <DocActionButton
                        onClick={() => {
                          setCommentsOpen((open) => !open);
                          if (!commentsOpen) setOutlineOpen(false);
                        }}
                        active={commentsOpen}
                        aria-label={t("Comments")}
                        aria-pressed={commentsOpen}
                        className="relative"
                      >
                        <MessageSquare className="size-4.5" strokeWidth={1.7} />
                        {unresolvedComments > 0 && (
                          <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-brand px-0.5 text-[9px] font-semibold leading-none text-white">
                            {unresolvedComments > 9 ? "9+" : unresolvedComments}
                          </span>
                        )}
                      </DocActionButton>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{t("Comments")}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <DocActionButton
                        onClick={() => setFindOpen(!findOpen)}
                        active={findOpen}
                        aria-label={t("Find in this document")}
                        aria-pressed={findOpen}
                      >
                        <span className="text-[12.5px] font-medium leading-none">{formatShortcut("⌘F")}</span>
                      </DocActionButton>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{t("Find in this document")}</TooltipContent>
                  </Tooltip>
                  {features.outline && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <DocActionButton
                          onClick={() => {
                            setOutlineOpen(!outlineOpen);
                            if (!outlineOpen) setCommentsOpen(false);
                          }}
                          active={outlineOpen}
                          aria-label={outlineOpen ? t("Hide outline") : t("Show outline")}
                          aria-pressed={outlineOpen}
                        >
                          <ListTree className="size-4.5" strokeWidth={1.7} />
                        </DocActionButton>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {outlineOpen ? t("Hide outline") : t("Show outline")}
                      </TooltipContent>
                    </Tooltip>
                  )}
                  <DocMenu docId={docId} />
                </div>
              </div>
              <DocTitle
                value={isLoaded ? title : ""}
                onChange={onTitleChange}
                onCommit={flushRename}
                inputRef={titleInputRef}
                onBlur={flushRename}
                onEnter={() => {
                  editorRef.current?.chain().focus("end").run();
                }}
              />

              <div ref={bodyRef} className="pt-5">
                {isLoaded && loaded ? (
                  <DocEditor
                    key={`${docId}:${revision}`}
                    initialContent={loaded.content}
                    features={features}
                    onChange={(json) => schedule(json)}
                    onEditorReady={(ed) => {
                      editorRef.current = ed;
                      setEditor(ed);
                    }}
                    onError={(msg) => setError(msg)}
                    onOutline={setOutline}
                    outlineEnabled={active && outlineVisible}
                  />
                ) : (
                  <div className="space-y-2.5 pt-2">
                    <div className="h-4 w-[62%] animate-pulse rounded bg-muted" />
                    <div className="h-4 w-[48%] animate-pulse rounded bg-muted" />
                    <div className="h-4 w-[55%] animate-pulse rounded bg-muted" />
                  </div>
                )}
              </div>

              {active && nodeName.trim() && !trashed && !focusMode && (
                <Mentions key={JSON.stringify([docKey, nodeName, revision])} id={docId} />
              )}
              {backlinks.length > 0 && (
                <section className="mt-10 border-t border-border/70 pt-3">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                    <Link2 className="size-3.5" strokeWidth={2} />
                    {t("Backlinks")}
                    <span className="tabular-nums opacity-70">{backlinks.length}</span>
                  </div>
                  <ul className="mt-1.5 space-y-0.5">
                    {backlinks.map((link) => (
                      <li key={link.id}>
                        <button
                          type="button"
                          title={link.context}
                          onClick={() => useWorkspace.getState().reveal(link.id)}
                          className="group flex w-full items-start gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent/60"
                        >
                          <ArrowUpRight className="mt-[3px] size-3.5 shrink-0 text-muted-foreground/70" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">
                              {link.title || t("Untitled")}
                            </span>
                            {link.context && (
                              <span className="mt-0.5 line-clamp-1 group-hover:line-clamp-4 group-focus:line-clamp-4 text-[11.5px] text-muted-foreground">
                                {link.context}
                              </span>
                            )}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </div>
        </div>

      </div>

      {active && commentsOpen && !focusMode && (
        <CommentsPanel
          docId={docId}
          editor={editor}
          onClose={() => setCommentsOpen(false)}
        />
      )}

      {active && outlineVisible && !focusMode && (
        <DocOutline
          items={outline}
          editor={editor}
          scrollRef={scrollRef}
          onClose={() => setOutlineOpen(false)}
        />
      )}

      {active && features.history && (
        <VersionHistoryDialog
          docId={docId}
          onRestored={() => {
            // same teardown order as a feature toggle: destroy while attached
            editorRef.current?.destroy();
            // clearing `loaded` before bumping the revision keeps the remounted
            // editor from being handed the pre-restore body
            saveQueue.cancel(docKey);
            setOutline([]);
            clearActiveEditor(editorRef.current);
            setEditor(null);
            setLoaded(null);
            setBanner(null);
            setRevision((value) => value + 1);
          }}
        />
      )}
    </div>
  );
}

function Mentions({ id }: { id: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void api.unlinkedMentions(id).then(rows => {
      if (live) setHits(rows);
    }).catch(err => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  if (!hits.length && !error) return null;
  return <section className="mt-8 text-xs text-muted-foreground">
    <button className="flex items-center gap-1 hover:text-brand" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight aria-hidden="true" className={cn("size-3.5", open && "rotate-90")} />
      {t("Unlinked mentions")}
    </button>
    {open && (error || hits.map(hit =>
      <button key={hit.id} className="mt-1 block w-full rounded p-2 text-left hover:bg-accent"
        onClick={() => useWorkspace.getState().reveal(hit.id)}>
        <strong className="block text-foreground">{hit.title || t("Untitled")}</strong>
        {hit.snippet}
      </button>))}
  </section>;
}
