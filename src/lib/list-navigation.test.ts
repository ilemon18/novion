import { expect, it } from "vitest";
import { moveSelection } from "./list-navigation";

it("wraps only within visible rows and keeps an empty list safe", () => {
  const rows = ["first", "second"];
  expect(rows[moveSelection(0, -1, rows.length)]).toBe("second");
  expect(rows[moveSelection(1, 1, rows.length)]).toBe("first");
  expect(moveSelection(12, 1, 2)).toBe(0);
  expect(moveSelection(0, -1, 0)).toBe(0);
});
