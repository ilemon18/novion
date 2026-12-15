import { create } from "zustand";
import { api, errorMessage, type CommentAnchor, type CommentItem } from "@/lib/tauri";
import { useRemote } from "./remote";
import { t } from "@/i18n";

interface CommentsState {
  docId: string | null;
  items: CommentItem[];
  loading: boolean;
  saving: boolean;
  lastSavedAt: number | null;
  error: string | null;
  load: (docId: string, silent?: boolean) => Promise<void>;
  add: (docId: string, body: string, anchor: CommentAnchor | null) => Promise<boolean>;
  setResolved: (docId: string, id: string, resolved: boolean) => Promise<void>;
  remove: (docId: string, id: string) => Promise<void>;
  reset: () => void;
}

/** Who is commenting. Sharing has a device name already; use it. */
export function commentAuthor(): string {
  const name = useRemote.getState().share?.deviceName?.trim();
  return name || t("This device");
}

/**
 * Comment threads for the open document.
 *
 * Kept in its own store (not inside workspace or the editor) because the panel
 * may be closed while the file still loads, and because every mutation returns
 * the whole thread from the backend — applying that reply keeps two windows and
 * a shared host in the same state without any diffing.
 */
export const useComments = create<CommentsState>((set, get) => ({
  docId: null,
  items: [],
  loading: false,
  saving: false,
  lastSavedAt: null,
  error: null,

  load: async (docId, silent = false) => {
    if (get().docId !== docId) {
      set({ docId, items: [], lastSavedAt: null, error: null });
    }
    if (!silent) set({ loading: true });
    try {
      const file = await api.listComments(docId);
      if (get().docId !== docId) return;
      set({ items: file.comments, loading: false, error: null });
    } catch (err) {
      if (get().docId === docId) {
        set({ loading: false, error: errorMessage(err) });
      }
    }
  },

  add: async (docId, body, anchor) => {
    set({ saving: true, error: null });
    try {
      const file = await api.addComment(docId, body, commentAuthor(), anchor);
      if (get().docId === docId) {
        set({ items: file.comments, saving: false, lastSavedAt: Date.now() });
      }
      return true;
    } catch (err) {
      if (get().docId === docId) {
        set({ saving: false, error: errorMessage(err) });
      }
      return false;
    }
  },

  setResolved: async (docId, id, resolved) => {
    set({ saving: true, error: null });
    try {
      const file = await api.updateComment(docId, id, { resolved });
      if (get().docId === docId) {
        set({ items: file.comments, saving: false, lastSavedAt: Date.now() });
      }
    } catch (err) {
      if (get().docId === docId) {
        set({ saving: false, error: errorMessage(err) });
      }
    }
  },

  remove: async (docId, id) => {
    set({ saving: true, error: null });
    try {
      const file = await api.deleteComment(docId, id);
      if (get().docId === docId) {
        set({ items: file.comments, saving: false, lastSavedAt: Date.now() });
      }
    } catch (err) {
      if (get().docId === docId) {
        set({ saving: false, error: errorMessage(err) });
      }
    }
  },

  reset: () => set({ docId: null, items: [], loading: false, lastSavedAt: null, error: null }),
}));
