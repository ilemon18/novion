import { create } from "zustand";
import {
  api,
  errorCode,
  errorMessage,
  onNotionProgress,
  type NotionAutoSyncInterval,
  type NotionProgress,
  type NotionState,
  type NotionSyncStats,
} from "@/lib/tauri";
import { saveQueue } from "@/lib/save-scheduler";

interface NotionStore {
  info: NotionState | null;
  loading: boolean;
  connecting: boolean;
  settingParent: boolean;
  savingAutoSync: boolean;
  syncing: boolean;
  progress: NotionProgress | null;
  error: string | null;
  lastErrorCode: string | null;
  lastStats: NotionSyncStats | null;
  load: () => Promise<void>;
  connect: (token: string) => Promise<boolean>;
  disconnect: () => Promise<void>;
  setParent: (target: string) => Promise<{ reset: boolean; title: string } | null>;
  setAutoSync: (enabled: boolean, intervalDays: NotionAutoSyncInterval) => Promise<boolean>;
  sync: (force?: boolean, mode?: "manual" | "auto", confirmation?: string) => Promise<NotionSyncStats | null>;
  clearError: () => void;
  resetStats: () => void;
}

let unlisten: (() => void) | null = null;
let syncInFlight: Promise<NotionSyncStats | null> | null = null;

export const useNotion = create<NotionStore>((set, get) => ({
  info: null,
  loading: false,
  connecting: false,
  settingParent: false,
  savingAutoSync: false,
  syncing: false,
  progress: null,
  error: null,
  lastErrorCode: null,
  lastStats: null,

  load: async () => {
    if (get().loading) return;
    set({ loading: true });
    try {
      if (!unlisten) {
        unlisten = await onNotionProgress((progress) => {
          if (get().syncing) set({ progress });
        });
      }
      const info = await api.notionGetState();
      set({ info, loading: false, error: null, lastErrorCode: null });
    } catch (err) {
      set({ loading: false, error: errorMessage(err), lastErrorCode: errorCode(err) });
    }
  },

  connect: async (token) => {
    set({ connecting: true, error: null, lastErrorCode: null });
    try {
      const result = await api.notionConnect(token);
      set({ info: result.state, connecting: false, lastErrorCode: null });
      return true;
    } catch (err) {
      set({ connecting: false, error: errorMessage(err), lastErrorCode: errorCode(err) });
      return false;
    }
  },

  disconnect: async () => {
    set({ connecting: true, error: null, lastErrorCode: null });
    try {
      const info = await api.notionDisconnect();
      set({ info, connecting: false, lastStats: null, progress: null, lastErrorCode: null });
    } catch (err) {
      set({ connecting: false, error: errorMessage(err), lastErrorCode: errorCode(err) });
    }
  },

  setParent: async (target) => {
    set({ settingParent: true, error: null, lastErrorCode: null });
    try {
      const result = await api.notionSetParent(target);
      set({ info: result.state, settingParent: false, lastErrorCode: null });
      return { reset: result.reset, title: result.title };
    } catch (err) {
      set({ settingParent: false, error: errorMessage(err), lastErrorCode: errorCode(err) });
      return null;
    }
  },

  setAutoSync: async (enabled, intervalDays) => {
    set({ savingAutoSync: true, error: null, lastErrorCode: null });
    try {
      const info = await api.notionSetAutoSync(enabled, intervalDays);
      set({ info, savingAutoSync: false });
      return true;
    } catch (err) {
      set({
        savingAutoSync: false,
        error: errorMessage(err),
        lastErrorCode: errorCode(err),
      });
      return false;
    }
  },

  sync: (force = false, mode = "manual", confirmation) => {
    // The UI disables its buttons while syncing, but the automatic
    // coordinator is another caller. Share the active promise so a due timer
    // can never launch a second push.
    if (syncInFlight) return syncInFlight;
    const run = (async () => {
      set({ syncing: true, progress: null, error: null, lastErrorCode: null, lastStats: null });
      try {
        // never push a stale snapshot: finish pending autosaves first
        await saveQueue.flushAll();
        const stats = await api.notionSync(force, mode === "manual" ? confirmation : undefined);
        const info = await api.notionGetState();
        set({ syncing: false, progress: null, lastStats: stats, info });

        // When nothing at all got through, the first failure is the run-level
        // reason (dead token, no permission, wrong target): show it as a banner.
        // It is language-independent, unlike matching on the message text.
        const attempted =
          stats.foldersCreated +
          stats.foldersRestored +
          stats.pagesCreated +
          stats.pagesUpdated +
          stats.pagesRestored +
          stats.pagesTrashed +
          stats.foldersTrashed;
        if (attempted === 0 && stats.failures.length > 0) {
          set({ error: stats.failures[0].message });
        }
        return stats;
      } catch (err) {
        const code = errorCode(err);
        const busyAutomatic = mode === "auto" && code === "notion_sync_busy";
        set({
          syncing: false,
          progress: null,
          error: busyAutomatic ? null : errorMessage(err),
          lastErrorCode: code,
        });
        return null;
      }
    })();
    syncInFlight = run;
    void run.finally(() => {
      if (syncInFlight === run) syncInFlight = null;
    });
    return run;
  },

  clearError: () => set({ error: null, lastErrorCode: null }),
  resetStats: () => set({ lastStats: null }),
}));
