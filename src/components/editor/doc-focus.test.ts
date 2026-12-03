import { describe, expect, it } from "vitest";
import { caretPointInRect } from "./doc-focus";

const rect = { left: 100, top: 50, right: 500, bottom: 400 };

describe("caretPointInRect", () => {
  it("keeps points already inside the editable box", () => {
    expect(caretPointInRect(220, 180, rect)).toEqual({ left: 220, top: 180 });
  });

  it("clamps far right and below points to the bottom-right edge", () => {
    expect(caretPointInRect(900, 900, rect)).toEqual({ left: 499, top: 399 });
  });

  it("clamps far left and above points to the top-left edge", () => {
    expect(caretPointInRect(-40, -40, rect)).toEqual({ left: 101, top: 51 });
  });

  it("clamps exactly on the borders inside the box", () => {
    expect(caretPointInRect(100, 50, rect)).toEqual({ left: 101, top: 51 });
    expect(caretPointInRect(500, 400, rect)).toEqual({ left: 499, top: 399 });
  });

  it("never produces coordinates past a degenerate rect", () => {
    const tiny = { left: 10, top: 20, right: 10, bottom: 20 };
    expect(caretPointInRect(999, 999, tiny)).toEqual({ left: 10, top: 20 });
    expect(caretPointInRect(-999, -999, tiny)).toEqual({ left: 10, top: 20 });
  });
});
