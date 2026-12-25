import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => data.delete(key),
    setItem: (key, value) => data.set(key, value),
  };
}

function browserRoot() {
  return {
    dataset: {} as Record<string, string>,
    classList: { toggle: vi.fn() },
    style: { colorScheme: "", setProperty: vi.fn() },
    lang: "",
  };
}

async function loadUi(storage: Storage) {
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
  return import("./ui");
}

let root: ReturnType<typeof browserRoot>;

beforeEach(() => {
  root = browserRoot();
  vi.stubGlobal("document", { documentElement: root });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Novion Paper theme", () => {
  it("defaults to system mode and removes legacy palette keys", async () => {
    const storage = memoryStorage({
      "novion:palette": "paper",
      "novion:palette-version": "1",
    });
    const { useUi } = await loadUi(storage);

    expect(useUi.getState().theme).toBe("system");
    expect("palette" in useUi.getState()).toBe(false);
    expect(storage.getItem("novion:palette")).toBeNull();
    expect(storage.getItem("novion:palette-version")).toBeNull();
  });

  it("persists the chosen display mode across reloads", async () => {
    const storage = memoryStorage();
    const first = await loadUi(storage);

    first.useUi.getState().setTheme("dark");
    expect(storage.getItem("novion:theme")).toBe("dark");

    vi.resetModules();
    const second = await import("./ui");
    expect(second.useUi.getState().theme).toBe("dark");
  });

  it("applies light and dark mode without writing a palette", async () => {
    const storage = memoryStorage();
    const { applyTheme } = await loadUi(storage);

    root.dataset.palette = "catppuccin";
    applyTheme("light");
    expect(root.dataset.palette).toBeUndefined();
    expect(root.classList.toggle).toHaveBeenLastCalledWith("dark", false);
    expect(root.style.colorScheme).toBe("light");

    applyTheme("dark");
    expect(root.dataset.palette).toBeUndefined();
    expect(root.classList.toggle).toHaveBeenLastCalledWith("dark", true);
    expect(root.style.colorScheme).toBe("dark");
  });

  it("reads and persists the expanded reading fonts", async () => {
    for (const font of ["plex", "literata", "newsreader", "merriweather"] as const) {
      const storage = memoryStorage({ "novion:doc-font": font });
      const { useUi } = await loadUi(storage);
      expect(useUi.getState().docFont).toBe(font);
    }

    const storage = memoryStorage();
    const { useUi, DOC_FONT_STACKS } = await loadUi(storage);

    useUi.getState().setDocFont("literata");
    expect(storage.getItem("novion:doc-font")).toBe("literata");
    expect(root.style.setProperty).toHaveBeenCalledWith(
      "--font-doc",
      DOC_FONT_STACKS.literata,
    );
    expect(root.style.setProperty).toHaveBeenCalledTimes(1);
  });

  it("keeps inherited fonts independent after a restart", async () => {
    const storage = memoryStorage({ "novion:doc-font": "inter" });
    const { useUi } = await loadUi(storage);
    expect(useUi.getState()).toMatchObject({ uiFont: "inter", titleFont: "inter" });
    useUi.getState().setDocFont("serif");
    useUi.getState().setTitleFont("newsreader");
    const next = await loadUi(storage);
    expect(next.useUi.getState()).toMatchObject({
      uiFont: "inter", titleFont: "newsreader", docFont: "serif",
    });
  });

  it("restores a scheme independently of display mode", async () => {
    const storage = memoryStorage({ "novion:color-scheme": "obsolete" });
    const { useUi } = await loadUi(storage);
    expect(useUi.getState().scheme).toBe("Paper");
    useUi.getState().setScheme("Linen");
    const next = await loadUi(storage);
    next.applyTheme("dark");
    expect(root.dataset.scheme).toBe("Linen");
  });

  it("falls back to the system font for an unknown stored font", async () => {
    const storage = memoryStorage({ "novion:doc-font": "unknown-face" });
    const { useUi } = await loadUi(storage);

    expect(useUi.getState().docFont).toBe("system");
  });

  it("keeps automatic updates off until the user opts in", async () => {
    const storage = memoryStorage();
    const first = await loadUi(storage);
    expect(first.useUi.getState().autoUpdate).toBe(false);

    first.useUi.getState().setAutoUpdate(true);
    expect(storage.getItem("novion:auto-update")).toBe("1");

    vi.resetModules();
    const second = await import("./ui");
    expect(second.useUi.getState().autoUpdate).toBe(true);

    second.useUi.getState().setAutoUpdate(false);
    expect(storage.getItem("novion:auto-update")).toBe("0");
  });

  it("falls back to off for an unrecognised stored auto-update value", async () => {
    const storage = memoryStorage({ "novion:auto-update": "yes" });
    const { useUi } = await loadUi(storage);
    expect(useUi.getState().autoUpdate).toBe(false);
  });

  it("keeps document tabs off for new and older profiles", async () => {
    const fresh = memoryStorage();
    const first = await loadUi(fresh);
    expect(first.useUi.getState().features.tabs).toBe(false);

    const older = memoryStorage({
      "novion:features": JSON.stringify({
        outline: true,
        history: true,
        bubbleMenu: true,
        richBlocks: true,
      }),
    });
    const second = await loadUi(older);
    expect(second.useUi.getState().features.tabs).toBe(false);
  });

  it("enables Agent with chat collapsed and remembers visibility independently", async () => {
    const storage = memoryStorage({
      "novion:features": JSON.stringify({ outline: true, tabs: true }),
    });
    const first = await loadUi(storage);
    expect(first.useUi.getState().features.agent).toBe(true);
    expect(first.useUi.getState().agentOpen).toBe(false);

    first.useUi.getState().setFeature("agent", false);
    first.useUi.getState().setAgentOpen(true);
    vi.resetModules();
    const second = await import("./ui");
    expect(second.useUi.getState().features.agent).toBe(false);
    expect(second.useUi.getState().agentOpen).toBe(true);
  });

});
