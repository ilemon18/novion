import { describe, expect, it } from "vitest";
import { cellBackgroundStyle } from "./table-colors";

describe("cellBackgroundStyle", () => {
  it("writes a hex background and a readable ink colour", () => {
    expect(cellBackgroundStyle("#f9e79a")).toEqual({
      style: "background-color: #f9e79a; color: #2f2f2c;",
    });
  });

  it("accepts short hex and rejects anything else", () => {
    expect(cellBackgroundStyle("#abc")).toHaveProperty("style");
    expect(cellBackgroundStyle("red")).toEqual({});
    expect(cellBackgroundStyle("url(javascript:alert(1))")).toEqual({});
    expect(cellBackgroundStyle(null)).toEqual({});
  });
});
