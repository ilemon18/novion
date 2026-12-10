import { describe, expect, it, vi } from "vitest";
import { saveQueue } from "./save-scheduler";

describe("save queue release", () => {
  it("flushes pending work and removes an idle entry", async () => {
    let calls = 0;
    saveQueue.schedule("release-basic", async () => {
      calls += 1;
    });

    await saveQueue.release("release-basic");

    expect(calls).toBe(1);
    expect(saveQueue.status("release-basic")).toBe("idle");
  });

  it("reports pending work until the queue is flushed", async () => {
    expect(saveQueue.hasPending()).toBe(false);
    saveQueue.schedule("pending-check", async () => {});
    expect(saveQueue.hasPending()).toBe(true);
    await saveQueue.flush("pending-check");
    expect(saveQueue.hasPending()).toBe(false);
  });

  it("writes a snapshot scheduled during an in-flight write right after it", async () => {
    const order: string[] = [];
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    saveQueue.schedule("drain-latest", async () => {
      order.push("first");
      await gate;
    });
    const flushing = saveQueue.flush("drain-latest");
    await new Promise((resolve) => setTimeout(resolve, 0));

    saveQueue.schedule("drain-latest", async () => {
      order.push("second");
    });
    openGate();
    await flushing;

    expect(order).toEqual(["first", "second"]);
    expect(saveQueue.hasPending()).toBe(false);
  });

  it("does not strand a pending write when flush runs during a write", async () => {
    let calls = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    saveQueue.schedule("flush-during-write", async () => {
      calls += 1;
      await gate;
    });
    const flushing = saveQueue.flush("flush-during-write");
    await new Promise((resolve) => setTimeout(resolve, 0));

    saveQueue.schedule("flush-during-write", async () => {
      calls += 1;
    });
    openGate();
    await flushing;

    expect(calls).toBe(2);
    expect(saveQueue.hasPending()).toBe(false);
  });

  it("clears retry bookkeeping after a later attempt succeeds", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let calls = 0;
      saveQueue.schedule("retry-once", async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient");
      });

      await vi.advanceTimersByTimeAsync(700);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1300);
      expect(calls).toBe(2);
      expect(saveQueue.hasPending()).toBe(false);
    } finally {
      saveQueue.cancel("retry-once");
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not cancel a save scheduled by a newer view of the same doc", async () => {
    let calls = 0;
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    saveQueue.schedule("release-race", async () => {
      calls += 1;
      if (calls === 1) await gate;
    });
    const releasing = saveQueue.release("release-race");

    // A quick close → reopen schedules new work while the first flush is still
    // in flight. The old cleanup must not delete the replacement entry.
    await Promise.resolve();
    saveQueue.schedule("release-race", async () => {
      calls += 1;
    });
    openGate();
    await releasing;
    await saveQueue.flush("release-race");

    expect(calls).toBe(2);
  });
});
