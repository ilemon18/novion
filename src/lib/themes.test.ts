import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { schemes } from "./themes";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");

function luminance(hex: string) {
  const [r, g, b] = hex.match(/[\da-f]{2}/gi)!.map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Read the literal color tokens used by the app, including inherited Paper defaults.
function tokens(selector: string) {
  const block = css.split("\n" + selector + " {")[1]?.split("}")[0];
  if (!block) throw new Error("Missing theme selector " + selector);
  return Object.fromEntries(
    Array.from(block.matchAll(/--([a-z-]+): (#[\da-f]{6});/gi), m => [m[1], luminance(m[2])]),
  );
}

for (const name of schemes) {
  describe(name, () => {
    for (const dark of [false, true]) {
      it(`keeps normal text contrast at 4.5:1 in ${dark ? "dark" : "light"} mode`, () => {
        const selector = `[data-scheme="${name}"]`;
        const colors = {
          ...tokens(":root"),
          ...(dark ? tokens(".dark") : {}),
          ...tokens(selector),
          ...(dark ? tokens(`.dark ${selector}, .dark${selector}`) : {}),
        };
        function check(ink: string, surface: string) {
          const a = colors[ink], b = colors[surface];
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          expect(ratio, ink + " on " + surface).toBeGreaterThanOrEqual(4.5);
        }
        for (const surface of ["background", "sidebar"]) {
          for (const ink of ["foreground", "muted-foreground", "brand"]) check(ink, surface);
        }
        check("brand-foreground", "brand-strong");
      });
    }
  });
}
