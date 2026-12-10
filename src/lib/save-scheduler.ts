/**
 * Keyed, debounced, single-flight autosave queue.
 *
 * - Debounces rapid edits (600ms) but never postpones a save beyond 2s.
 * - Serialises writes per key so the same document is never written concurrently.
 * - Retries failed writes with backoff and keeps the dirty payload alive.
 * - Runs entirely outside React; the editor only pushes a closure.
 */
export type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";

type Run = () => Promise<void>;

interface Entry {
  run: Run | null;
  debounce: ReturnType<typeof setTimeout> | null;
  maxWait: ReturnType<typeof setTimeout> | null;
  retry: ReturnType<typeof setTimeout> | null;
  inflight: boolean;
  pending: boolean;
  failures: number;
  status: SaveStatus;
  /** bumped by every schedule(), so unmount cleanup cannot cancel a newer view */
  generation: number;
  /** flush()/release() calls waiting for the current in-flight write */
  idleWaiters: (() => void)[];
}

const DEBOUNCE_MS = 600;
const MAX_WAIT_MS = 2000;
const RETRY_BASE_MS = 1200;
const MAX_RETRIES = 3;

const entries = new Map<string, Entry>();
const listeners = new Set<(key: string, status: SaveStatus) => void>();

function entry(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    e = {
      run: null,
      debounce: null,
      maxWait: null,
      retry: null,
      inflight: false,
      pending: false,
      failures: 0,
      status: "idle",
      generation: 0,
      idleWaiters: [],
    };
    entries.set(key, e);
  }
  return e;
}

function emit(key: string, status: SaveStatus) {
  const e = entry(key);
  if (e.status === status) return;
  e.status = status;
  listeners.forEach((fn) => fn(key, status));
}

function clearTimers(e: Entry) {
  if (e.debounce) clearTimeout(e.debounce);
  if (e.maxWait) clearTimeout(e.maxWait);
  e.debounce = null;
  e.maxWait = null;
}

function signalIdle(e: Entry) {
  const waiters = e.idleWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

async function waitForIdle(e: Entry) {
  while (e.inflight) {
    await new Promise<void>((resolve) => e.idleWaiters.push(resolve));
  }
}

async function drain(key: string) {
  // A flush()/release() waiter can wake after cancel() removed the entry.
  // Do not recreate it just to discover there is nothing to write.
  const e = entries.get(key);
  if (!e) return;
  clearTimers(e);
  if (e.inflight) return;

  // While a write is in flight, schedule() may replace e.run with a newer
  // snapshot. Keep writing until no newer snapshot is pending; the old
  // recursive drain() returned immediately because inflight was still true.
  while (e.pending && e.run) {
    const run = e.run;
    e.pending = false;
    e.inflight = true;
    emit(key, "saving");
    try {
      await run();
      e.failures = 0;
    } catch (err) {
      // A save cancelled from its own run (deleted document, corrupt file,
      // conflict pause) must not schedule a retry for an entry that is gone.
      if (entries.get(key) !== e) return;
      console.error("[novion] save failed", key, err);
      e.failures += 1;
      e.pending = true;
      if (e.failures > MAX_RETRIES) {
        emit(key, "error");
      } else {
        emit(key, "dirty");
        e.retry = setTimeout(() => {
          // Clear before draining so a successful retry can report "saved" and
          // hasPending() stops treating the entry as stuck.
          e.retry = null;
          void drain(key);
        }, RETRY_BASE_MS * e.failures);
      }
      return;
    } finally {
      e.inflight = false;
      signalIdle(e);
    }
    // The debounce that schedule() armed while we were writing is obsolete:
    // its snapshot is about to be written by the next loop iteration.
    clearTimers(e);
  }
  if (!e.retry) emit(key, "saved");
}

export const saveQueue = {
  schedule(key: string, run: Run) {
    const e = entry(key);
    e.run = run;
    e.pending = true;
    e.generation += 1;
    e.failures = 0;
    if (e.retry) {
      clearTimeout(e.retry);
      e.retry = null;
    }
    if (e.debounce) clearTimeout(e.debounce);
    e.debounce = setTimeout(() => void drain(key), DEBOUNCE_MS);
    if (!e.maxWait) e.maxWait = setTimeout(() => void drain(key), MAX_WAIT_MS);
    if (!e.inflight) emit(key, "dirty");
  },

  /** Force an immediate write (document switch, ⌘S, window blur). */
  async flush(key: string) {
    const e = entries.get(key);
    if (!e) return;
    if (e.retry) {
      clearTimeout(e.retry);
      e.retry = null;
    }
    // Never return while a write is in flight: version-history snapshots,
    // storage switches and window blur all rely on this being a real flush.
    for (;;) {
      await waitForIdle(e);
      await drain(key);
      if (entries.get(key) !== e || e.retry) return;
      if (!e.inflight && !e.pending) return;
      if (!e.run) {
        e.pending = false;
        return;
      }
    }
  },

  /** True when a document still has unsaved work or a write in flight. */
  hasPending(): boolean {
    for (const e of entries.values()) {
      if (e.pending || e.inflight || e.retry) return true;
      if (e.status === "dirty" || e.status === "saving") return true;
    }
    return false;
  },

  /** Flush every pending document (used before switching the storage root). */
  async flushAll() {
    await Promise.all([...entries.keys()].map((key) => saveQueue.flush(key)));
  },

  /**
   * Flush a view that is being unmounted (tab closed / evicted), then drop its
   * entry only when no newer DocView has scheduled work for the same document.
   * A quick close → reopen therefore cannot have its save cancelled by the old
   * instance's cleanup.
   */
  async release(key: string) {
    const e = entries.get(key);
    if (!e) return;
    const generation = e.generation;
    if (e.retry) {
      clearTimeout(e.retry);
      e.retry = null;
    }
    await waitForIdle(e);
    await drain(key);
    const current = entries.get(key);
    if (
      current === e &&
      current.generation === generation &&
      !current.pending &&
      !current.retry &&
      !current.inflight
    ) {
      entries.delete(key);
    }
  },

  /** Drop pending work for a key (document closed / deleted). */
  cancel(key: string) {
    const e = entries.get(key);
    if (!e) return;
    clearTimers(e);
    if (e.retry) clearTimeout(e.retry);
    e.pending = false;
    e.run = null;
    entries.delete(key);
  },

  status(key: string): SaveStatus {
    return entries.get(key)?.status ?? "idle";
  },

  subscribe(fn: (key: string, status: SaveStatus) => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
