import { expect, it } from "vitest";
import { isImeKey } from "./use-ime-safe-input";

it("leaves candidate confirmation and navigation to the IME", () => {
  for (const keyCode of [13, 38, 40]) {
    expect(isImeKey({ isComposing: true, keyCode })).toBe(true);
    expect(isImeKey({ isComposing: false, keyCode })).toBe(false);
  }
  expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true);
});
