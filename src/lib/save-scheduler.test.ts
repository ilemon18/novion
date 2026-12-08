import { describe, expect, it } from "vitest";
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
