import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotionSyncStats } from "@/lib/tauri";

vi.mock("@/store/notion", () => ({ useNotion: { getState: () => ({}) } }));
vi.mock("@/store/remote", () => ({ useRemote: { getState: () => ({}) } }));
vi.mock("@/store/workspace", () => ({ useWorkspace: { getState: () => ({}) } }));

import {
  NOTION_AUTO_SYNC_BUSY_RETRY_MS,
  NOTION_AUTO_SYNC_MAX_TIMER_MS,
  createNotionAutoSyncController,
  notionAutoSyncDueAt,
  type NotionAutoSyncView,
} from "./notion-auto-sync";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 10);
const stats = {} as NotionSyncStats;

function view(overrides: Partial<NotionAutoSyncView> = {}): NotionAutoSyncView {
  return {
    allowed: true,
    enabled: true,
    connected: true,
    hasTarget: true,
    lastSyncAt: T0,
    intervalDays: 1,
    syncing: false,
    ...overrides,
  };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Notion automatic sync schedule", () => {
  it("is disabled unless every prerequisite is present", () => {
    expect(notionAutoSyncDueAt(view({ enabled: false }), T0)).toBeNull();
    expect(notionAutoSyncDueAt(view({ connected: false }), T0)).toBeNull();
    expect(notionAutoSyncDueAt(view({ hasTarget: false }), T0)).toBeNull();
    expect(notionAutoSyncDueAt(view({ allowed: false }), T0)).toBeNull();
    expect(notionAutoSyncDueAt(view({ intervalDays: 2 }), T0)).toBeNull();
  });

  it("calculates 1, 7, and 30 day intervals from the last successful sync", () => {
    expect(notionAutoSyncDueAt(view({ intervalDays: 1 }), T0)).toBe(T0 + DAY_MS);
    expect(notionAutoSyncDueAt(view({ intervalDays: 7 }), T0)).toBe(T0 + 7 * DAY_MS);
    expect(notionAutoSyncDueAt(view({ intervalDays: 30 }), T0)).toBe(T0 + 30 * DAY_MS);
  });

  it("is due immediately when enabling before the first sync", () => {
    expect(notionAutoSyncDueAt(view({ lastSyncAt: 0 }), T0)).toBe(T0);
  });

  it("does nothing while disabled", async () => {
    let current = view({ enabled: false });
    const sync = vi.fn(async () => stats);
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    await vi.advanceTimersByTimeAsync(60 * DAY_MS);
    expect(sync).not.toHaveBeenCalled();
    current = view({ enabled: false });
  });

  it("runs an overdue sync once, then schedules from the new success time", async () => {
    const current = view({ lastSyncAt: Date.now() - 2 * DAY_MS });
    const sync = vi.fn(async () => {
      current.lastSyncAt = Date.now();
      return stats;
    });
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("recomputes the timer when a manual sync advances lastSyncAt", async () => {
    let current = view({ intervalDays: 7 });
    const sync = vi.fn(async () => {
      current.lastSyncAt = Date.now();
      return stats;
    });
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    current = { ...current, lastSyncAt: Date.now() };
    controller.evaluate();

    await vi.advanceTimersByTimeAsync(5 * DAY_MS);
    expect(sync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("waits a full interval after a failure instead of retrying in a loop", async () => {
    const current = view({ lastSyncAt: Date.now() });
    const sync = vi.fn(async () => null);
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => "notion_network",
      },
    );

    controller.evaluate();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("retries a busy run after one minute without counting it as an interval failure", async () => {
    const current = view({ lastSyncAt: Date.now() - DAY_MS });
    let busy = true;
    const sync = vi.fn(async () => {
      if (busy) return null;
      current.lastSyncAt = Date.now();
      return stats;
    });
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => (busy ? "notion_sync_busy" : null),
      },
    );

    controller.evaluate();
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(NOTION_AUTO_SYNC_BUSY_RETRY_MS - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    busy = false;
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("chunks the 30-day timer below the browser timeout ceiling", async () => {
    const current = view({ intervalDays: 30 });
    const sync = vi.fn(async () => {
      current.lastSyncAt = Date.now();
      return stats;
    });
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30 * DAY_MS - 1_000);
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(NOTION_AUTO_SYNC_MAX_TIMER_MS).toBeLessThan(30 * DAY_MS);
    controller.dispose();
  });

  it("runs once on wake when several intervals were missed", async () => {
    const current = view({ intervalDays: 1 });
    const sync = vi.fn(async () => {
      current.lastSyncAt = Date.now();
      return stats;
    });
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    vi.setSystemTime(T0 + 5 * DAY_MS);
    controller.wake();
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DAY_MS - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("skips while remote or when the target disappears", async () => {
    let current = view({ allowed: false, lastSyncAt: 0 });
    const sync = vi.fn(async () => stats);
    const controller = createNotionAutoSyncController(
      () => current,
      {
        now: Date.now,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (handle) => clearTimeout(handle),
        sync,
        errorCode: () => null,
      },
    );

    controller.evaluate();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(sync).not.toHaveBeenCalled();

    current = view({ hasTarget: false, lastSyncAt: 0 });
    controller.evaluate();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(sync).not.toHaveBeenCalled();
    controller.dispose();
  });
});
