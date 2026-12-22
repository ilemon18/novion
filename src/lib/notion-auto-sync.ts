import type { NotionSyncStats } from "@/lib/tauri";
import { useNotion } from "@/store/notion";
import { useRemote } from "@/store/remote";
import { useWorkspace } from "@/store/workspace";

export const NOTION_AUTO_SYNC_BUSY_RETRY_MS = 60_000;
export const NOTION_AUTO_SYNC_MAX_TIMER_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_INTERVALS = new Set([1, 7, 30]);

/** The small slice of app state that decides whether an automatic run is due. */
export interface NotionAutoSyncView {
  /** local workspace is ready and no remote workspace is active */
  allowed: boolean;
  enabled: boolean;
  connected: boolean;
  hasTarget: boolean;
  lastSyncAt: number;
  intervalDays: number;
  syncing: boolean;
}

/**
 * Wall-clock time of the next automatic run, or null when it cannot run.
 *
 * `lastFailedAt` keeps a failed automatic attempt from immediately becoming
 * due again on every timer tick. An overdue successful run is due now.
 */
export function notionAutoSyncDueAt(
  view: NotionAutoSyncView,
  now: number,
  lastFailedAt = 0,
  retryAt: number | null = null,
): number | null {
  if (!view.allowed || !view.enabled || !view.connected || !view.hasTarget) return null;
  if (!VALID_INTERVALS.has(view.intervalDays)) return null;
  if (retryAt !== null) return retryAt;
  const baseline = Math.max(view.lastSyncAt, lastFailedAt);
  return baseline > 0 ? baseline + view.intervalDays * DAY_MS : now;
}

export interface NotionAutoSyncEnvironment {
  now: () => number;
  setTimeout: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  sync: () => Promise<NotionSyncStats | null>;
  errorCode: () => string | null;
}

export interface NotionAutoSyncController {
  evaluate: () => void;
  wake: () => void;
  dispose: () => void;
}

/** Testable timer/backoff state machine around the existing Notion sync action. */
export function createNotionAutoSyncController(
  read: () => NotionAutoSyncView,
  env: NotionAutoSyncEnvironment,
): NotionAutoSyncController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let disposed = false;
  let lastFailedAt = 0;
  let retryAt: number | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      env.clearTimeout(timer);
      timer = null;
    }
  };

  const evaluate = () => {
    if (disposed) return;
    clearTimer();
    const view = read();
    if (running || view.syncing) return;

    const dueAt = notionAutoSyncDueAt(view, env.now(), lastFailedAt, retryAt);
    if (dueAt === null) {
      lastFailedAt = 0;
      retryAt = null;
      return;
    }

    const delay = dueAt - env.now();
    if (delay > 0) {
      // Chromium caps setTimeout at 2^31-1 ms (about 24.8 days), which is less
      // than the 30-day option. Chunking also re-evaluates after clock jumps.
      timer = env.setTimeout(evaluate, Math.min(delay, NOTION_AUTO_SYNC_MAX_TIMER_MS));
      return;
    }

    running = true;
    void Promise.resolve(env.sync())
      .then((stats) => {
        if (disposed) return;
        const finishedAt = env.now();
        if (stats) {
          lastFailedAt = 0;
          retryAt = null;
        } else if (env.errorCode() === "notion_sync_busy") {
          retryAt = finishedAt + NOTION_AUTO_SYNC_BUSY_RETRY_MS;
        } else {
          lastFailedAt = finishedAt;
          retryAt = null;
        }
      })
      .catch(() => {
        if (!disposed) {
          lastFailedAt = env.now();
          retryAt = null;
        }
      })
      .finally(() => {
        running = false;
        evaluate();
      });
  };

  return {
    evaluate,
    wake: evaluate,
    dispose: () => {
      disposed = true;
      clearTimer();
    },
  };
}

let started = false;
let controller: NotionAutoSyncController | null = null;

/**
 * Starts the app-wide automatic sync coordinator once. It loads Notion state
 * without requiring Settings to be opened and reuses the normal store action,
 * which flushes pending autosaves and shares the backend sync lock.
 */
export function startNotionAutoSyncWatcher() {
  if (started) return;
  started = true;

  void useNotion.getState().load();
  controller = createNotionAutoSyncController(
    () => {
      const notion = useNotion.getState();
      const workspace = useWorkspace.getState();
      const remote = useRemote.getState();
      const info = notion.info;
      return {
        // A null remote status means we do not yet know which workspace is
        // active. Fail closed until startup discovery finishes.
        allowed: workspace.ready && remote.status !== null && !remote.status.connected,
        enabled: info?.autoSync ?? false,
        connected: info?.connected ?? false,
        hasTarget: !!info?.parentPageId,
        lastSyncAt: info?.lastSyncAt ?? 0,
        intervalDays: info?.autoSyncIntervalDays ?? 1,
        syncing: notion.syncing,
      };
    },
    {
      now: Date.now,
      setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
      sync: () => useNotion.getState().sync(false, "auto"),
      errorCode: () => useNotion.getState().lastErrorCode,
    },
  );

  const evaluate = () => controller?.evaluate();
  useNotion.subscribe(evaluate);
  useWorkspace.subscribe(evaluate);
  useRemote.subscribe(evaluate);

  if (typeof window !== "undefined") window.addEventListener("focus", evaluate);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") evaluate();
    });
  }

  evaluate();
}
