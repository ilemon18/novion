import { readScheme, type Scheme } from "@/lib/themes";
import { create } from "zustand";
import { applyLocale, isLocale, type Locale } from "@/i18n/locale";

export type ThemeMode = "system" | "light" | "dark";
export type SettingsSection =
  | "general"
  | "editor"
  | "agent"
  | "appearance"
  | "storage"
  | "sharing"
  | "mcp"
  | "notion"
  | "maintenance"
  | "about";

/** Built-in typefaces; the whole interface and the document both use them. */
export type DocFontId =
  | "system"
  | "inter"
  | "plex"
  | "serif"
  | "literata"
  | "newsreader"
  | "merriweather"
  | "mono";

export const DOC_FONT_IDS: DocFontId[] = [
  "system",
  "inter",
  "plex",
  "serif",
  "literata",
  "newsreader",
  "merriweather",
  "mono",
];

/**
 * Latin faces ship with the app (`src/assets/fonts`, OFL). Each stack ends in
 * the platform CJK faces so Chinese/Japanese/Korean text keeps a sensible
 * companion instead of falling back to an arbitrary default.
 */
export const DOC_FONT_STACKS: Record<DocFontId, string> = {
  // Each stack keeps the macOS faces first and names the Windows equivalents
  // after them, so switching platforms does not silently fall back to Arial.
  system:
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", Arial, sans-serif',
  inter:
    '"Inter Variable", -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", Arial, sans-serif',
  plex:
    '"IBM Plex Sans Variable", "Inter Variable", -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", Arial, sans-serif',
  serif:
    '"Source Serif 4 Variable", "Source Serif 4", Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif',
  literata:
    '"Literata Variable", "Source Serif 4 Variable", Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif',
  newsreader:
    '"Newsreader Variable", "Source Serif 4 Variable", Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif',
  merriweather:
    '"Merriweather Variable", "Source Serif 4 Variable", Georgia, "Songti SC", "Noto Serif CJK SC", SimSun, serif',
  mono:
    '"JetBrains Mono Variable", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Cascadia Mono", "PingFang SC", monospace',
};

const THEME_KEY = "novion:theme";
const LOCALE_KEY = "novion:locale";
/* Removed in the single-theme release; cleaned once when the store loads. */
const LEGACY_PALETTE_KEY = "novion:palette";
const LEGACY_PALETTE_VERSION_KEY = "novion:palette-version";
const FEATURES_KEY = "novion:features";
const AUTO_UPDATE_KEY = "novion:auto-update";
const WIDTH_KEY = "novion:sidebar-width";
const SIDEBAR_OPEN_KEY = "novion:sidebar-open";
const SETTINGS_SECTION_KEY = "novion:settings-section";
const FONT_SIZE_KEY = "novion:doc-font-size";
const FONT_SIZE_VERSION_KEY = "novion:doc-font-size-v";
const SCHEME_KEY = "novion:color-scheme";
const UI_FONT_KEY = "novion:ui-font";
const TITLE_FONT_KEY = "novion:title-font";
const DOC_FONT_KEY = "novion:doc-font";
const OUTLINE_KEY = "novion:outline-open";
const AGENT_OPEN_KEY = "novion:agent-open";
const AGENT_WIDTH_KEY = "novion:agent-width";
const FONT_SIZE_VERSION = 3;

export const FONT_SIZE_MIN = 13;
export const FONT_SIZE_MAX = 20;
export const FONT_SIZE_DEFAULT = 17;
/** the default shipped before v3; see the migration note in `readFontSize` */
const FONT_SIZE_PREVIOUS_DEFAULT = 14;

function removeLegacyPalettePreference() {
  try {
    localStorage.removeItem(LEGACY_PALETTE_KEY);
    localStorage.removeItem(LEGACY_PALETTE_VERSION_KEY);
  } catch {
    /* storage can be unavailable in hardened webviews; no theme depends on it */
  }
}

removeLegacyPalettePreference();

function readTheme(): ThemeMode {
  const v = localStorage.getItem(THEME_KEY);
  return v === "light" || v === "dark" || v === "system" ? v : "system";
}

/**
 * English is the shipped default. A stored choice always wins; anything
 * unrecognised (older profile, hand-edited storage) falls back to English.
 */
function readLocale(): Locale {
  const v = localStorage.getItem(LOCALE_KEY);
  return isLocale(v) ? v : "en";
}

function readDocFont(key = DOC_FONT_KEY): DocFontId {
  const v = localStorage.getItem(key) ?? localStorage.getItem(DOC_FONT_KEY);
  return DOC_FONT_IDS.includes(v as DocFontId) ? (v as DocFontId) : "system";
}

/**
 * Background update checks are opt-in (same default as flash): a profile with
 * no key gets `false`, and only an explicit "1" turns them on. Settings → About
 * keeps the manual check available either way.
 */
function readAutoUpdate(): boolean {
  return localStorage.getItem(AUTO_UPDATE_KEY) === "1";
}

/**
 * Optional features a user can switch off to cut resident work (outline tree,
 * version-history snapshots, the formatting bubble, KaTeX / image controls).
 *
 * A profile without a key gets the default. The *schemas* of toc / math /
 * image stay registered even when a flag is off — dropping a node type would
 * make TipTap discard those nodes on the next save.
 *
 * `tabs` is deliberately off by default: it changes the main view and keeps a
 * small pool of editors warm, so users opt into it from Settings → General.
 */
export interface FeatureFlags {
  agent: boolean;
  outline: boolean;
  history: boolean;
  bubbleMenu: boolean;
  richBlocks: boolean;
  tabs: boolean;
}

export const FEATURE_DEFAULTS: FeatureFlags = {
  agent: true,
  outline: true,
  history: true,
  bubbleMenu: true,
  richBlocks: true,
  tabs: false,
};

function readFeatures(): FeatureFlags {
  try {
    const raw = localStorage.getItem(FEATURES_KEY);
    if (!raw) return FEATURE_DEFAULTS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return FEATURE_DEFAULTS;
    const stored = parsed as Partial<Record<keyof FeatureFlags, unknown>>;
    const next = { ...FEATURE_DEFAULTS };
    for (const key of Object.keys(FEATURE_DEFAULTS) as (keyof FeatureFlags)[]) {
      if (typeof stored[key] === "boolean") next[key] = stored[key] as boolean;
    }
    return next;
  } catch {
    return FEATURE_DEFAULTS;
  }
}

function readWidth(): number {
  const v = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(v) && v >= 180 && v <= 420 ? v : 248;
}

/** Hidden only when the user explicitly collapsed it once. */
function readSidebarOpen(): boolean {
  return localStorage.getItem(SIDEBAR_OPEN_KEY) !== "0";
}

function readAgentOpen(): boolean {
  return localStorage.getItem(AGENT_OPEN_KEY) === "1";
}

function readAgentWidth(): number {
  const value = Number(localStorage.getItem(AGENT_WIDTH_KEY));
  return Number.isFinite(value) && value >= 300 && value <= 480 ? value : 360;
}

const clampFontSize = (v: number) =>
  Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(v)));

function readFontSize(): number {
  const raw = localStorage.getItem(FONT_SIZE_KEY);
  // NOTE: `Number(null)` is 0 (finite!), which used to clamp a fresh profile
  // down to 13px instead of using the default — treat "no key" as unset.
  const stored = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);

  let value = Number.isFinite(stored) ? stored : FONT_SIZE_DEFAULT;

  if (localStorage.getItem(FONT_SIZE_VERSION_KEY) !== String(FONT_SIZE_VERSION)) {
    // v2 normalised every profile onto the then-default (14px) and *wrote that
    // number back*, so a stored 14 is indistinguishable from "never touched".
    // Migrate that old default once; values the
    // user picked by hand (13, 16–20) are kept.
    if (!Number.isFinite(stored) || stored === FONT_SIZE_PREVIOUS_DEFAULT) {
      value = FONT_SIZE_DEFAULT;
    }
    localStorage.setItem(FONT_SIZE_VERSION_KEY, String(FONT_SIZE_VERSION));
  }

  const size = clampFontSize(value);
  localStorage.setItem(FONT_SIZE_KEY, String(size));
  return size;
}

function readSettingsSection(): SettingsSection {
  const v = localStorage.getItem(SETTINGS_SECTION_KEY);
  return v === "general" ||
    v === "editor" ||
    v === "agent" ||
    v === "appearance" ||
    v === "storage" ||
    v === "sharing" ||
    v === "mcp" ||
    v === "notion" ||
    v === "maintenance" ||
    v === "about"
    ? v
    : "general";
}

export interface ConfirmState {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm?: () => void;
}

export type NoticeTone = "info" | "success" | "error";

export interface Notice {
  id: number;
  text: string;
  tone: NoticeTone;
  /** optional single action, e.g. "在 Finder 中显示" */
  actionLabel?: string;
  action?: () => void;
}

export interface NoticeOptions {
  tone?: NoticeTone;
  /** milliseconds; 0 keeps it until dismissed */
  timeout?: number;
  actionLabel?: string;
  action?: () => void;
}

let noticeSeq = 0;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

export interface UiState {
  theme: ThemeMode;
  /** UI language; English unless the user picked something else */
  locale: Locale;
  /** check and download new versions in the background at launch; install stays manual */
  autoUpdate: boolean;
  /** optional features the user can switch off (see `FeatureFlags`) */
  features: FeatureFlags;
  /** bumps on every feature toggle, so the editor can remount with new options */
  featuresRev: number;
  /** document body size in px (13–20) */
  fontSize: number;
  scheme: Scheme;
  uiFont: DocFontId;
  titleFont: DocFontId;
  setScheme: (scheme: Scheme) => void;
  setUiFont: (font: DocFontId) => void;
  setTitleFont: (font: DocFontId) => void;
  docFont: DocFontId;
  sidebarWidth: number;
  /** false = the left rail is collapsed and the content gets the full width */
  sidebarOpen: boolean;
  agentWidth: number;
  agentOpen: boolean;
  confirm: ConfirmState;
  searchOpen: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  /** ⌘⇧P action palette */
  commandOpen: boolean;
  /** ⌘P title-only quick switcher */
  quickOpen: boolean;
  /** session-only: hide the shell chrome around the open document */
  focusMode: boolean;
  /** when set, the quick switcher acts as a "pick a note" dialog */
  docPick: ((id: string) => void) | null;
  /** right-hand heading outline of the open document */
  outlineOpen: boolean;
  /** in-document find bar (⌘F) */
  findOpen: boolean;
  /** prefilled query for the find bar, set when a global search hit is opened */
  findSeed: string | null;
  /** document whose version history dialog is open */
  historyDocId: string | null;
  notice: Notice | null;
  setTheme: (t: ThemeMode) => void;
  setLocale: (locale: Locale) => void;
  setAutoUpdate: (enabled: boolean) => void;
  setFeature: <K extends keyof FeatureFlags>(key: K, value: FeatureFlags[K]) => void;
  setFontSize: (px: number) => void;
  setDocFont: (font: DocFontId) => void;
  setSidebarWidth: (w: number) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setAgentWidth: (w: number) => void;
  setAgentOpen: (open: boolean) => void;
  toggleAgent: () => void;
  askConfirm: (state: Omit<ConfirmState, "open">) => void;
  closeConfirm: () => void;
  setSearchOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsSection: (section: SettingsSection) => void;
  setCommandOpen: (open: boolean) => void;
  setQuickOpen: (open: boolean) => void;
  setFocusMode: (open: boolean) => void;
  toggleFocusMode: () => void;
  requestDocPick: (onPick: (id: string) => void) => void;
  cancelDocPick: () => void;
  setOutlineOpen: (open: boolean) => void;
  toggleOutline: () => void;
  setFindOpen: (open: boolean) => void;
  setFindSeed: (seed: string | null) => void;
  openHistory: (docId: string) => void;
  closeHistory: () => void;
  notify: (text: string, options?: NoticeOptions) => void;
  dismissNotice: () => void;
}

export const useUi = create<UiState>((set, get) => ({
  theme: readTheme(),
  locale: readLocale(),
  autoUpdate: readAutoUpdate(),
  features: readFeatures(),
  featuresRev: 0,
  fontSize: readFontSize(),
  scheme: readScheme(localStorage.getItem(SCHEME_KEY)),
  uiFont: readDocFont(UI_FONT_KEY),
  titleFont: readDocFont(TITLE_FONT_KEY),
  docFont: readDocFont(),
  sidebarWidth: readWidth(),
  sidebarOpen: readSidebarOpen(),
  agentWidth: readAgentWidth(),
  agentOpen: readAgentOpen(),
  confirm: { open: false, title: "" },
  searchOpen: false,
  settingsOpen: false,
  settingsSection: readSettingsSection(),
  commandOpen: false,
  quickOpen: false,
  focusMode: false,
  docPick: null,
  outlineOpen: localStorage.getItem(OUTLINE_KEY) === "1",
  findOpen: false,
  findSeed: null,
  historyDocId: null,
  notice: null,

  setTheme: (theme) => {
    localStorage.setItem(THEME_KEY, theme);
    set({ theme });
  },

  setLocale: (locale) => {
    localStorage.setItem(LOCALE_KEY, locale);
    applyLocale(locale);
    set({ locale });
  },

  setAutoUpdate: (autoUpdate) => {
    localStorage.setItem(AUTO_UPDATE_KEY, autoUpdate ? "1" : "0");
    set({ autoUpdate });
  },

  setFeature: (key, value) => {
    const features = { ...get().features, [key]: value };
    localStorage.setItem(FEATURES_KEY, JSON.stringify(features));
    // Tabs and Agent change the shell, not TipTap's extension list. Bumping
    // featuresRev would needlessly tear down every warm editor as the user
    // flips either switch.
    set((state) => ({
      features,
      featuresRev: key === "tabs" || key === "agent" ? state.featuresRev : state.featuresRev + 1,
    }));
  },

  setFontSize: (px) => {
    const size = clampFontSize(px);
    localStorage.setItem(FONT_SIZE_KEY, String(size));
    localStorage.setItem(FONT_SIZE_VERSION_KEY, String(FONT_SIZE_VERSION));
    applyFontSize(size);
    set({ fontSize: size });
  },

  setScheme: (scheme) => {
    localStorage.setItem(SCHEME_KEY, scheme);
    document.documentElement.dataset.scheme = scheme;
    set({ scheme });
  },

  setUiFont: (uiFont) => {
    localStorage.setItem(UI_FONT_KEY, uiFont);
    applyFont("ui", uiFont);
    set({ uiFont });
  },

  setTitleFont: (titleFont) => {
    localStorage.setItem(TITLE_FONT_KEY, titleFont);
    applyFont("title", titleFont);
    set({ titleFont });
  },

  setDocFont: (docFont) => {
    // Freeze the two inherited preferences before changing the legacy key.
    localStorage.setItem(UI_FONT_KEY, useUi.getState().uiFont);
    localStorage.setItem(TITLE_FONT_KEY, useUi.getState().titleFont);
    localStorage.setItem(DOC_FONT_KEY, docFont);
    applyFont("doc", docFont);
    set({ docFont });
  },

  setSidebarWidth: (w) => {
    const width = Math.min(420, Math.max(180, Math.round(w)));
    localStorage.setItem(WIDTH_KEY, String(width));
    set({ sidebarWidth: width });
  },

  setSidebarOpen: (sidebarOpen) => {
    localStorage.setItem(SIDEBAR_OPEN_KEY, sidebarOpen ? "1" : "0");
    set({ sidebarOpen });
  },

  toggleSidebar: () => {
    const next = !get().sidebarOpen;
    localStorage.setItem(SIDEBAR_OPEN_KEY, next ? "1" : "0");
    set({ sidebarOpen: next });
  },

  setAgentWidth: (w) => {
    const width = Math.min(480, Math.max(300, Math.round(w)));
    localStorage.setItem(AGENT_WIDTH_KEY, String(width));
    set({ agentWidth: width });
  },

  setAgentOpen: (agentOpen) => {
    localStorage.setItem(AGENT_OPEN_KEY, agentOpen ? "1" : "0");
    set({ agentOpen });
  },

  toggleAgent: () => {
    const next = !get().agentOpen;
    localStorage.setItem(AGENT_OPEN_KEY, next ? "1" : "0");
    set({ agentOpen: next });
  },

  askConfirm: (state) => set({ confirm: { ...state, open: true } }),

  closeConfirm: () => set({ confirm: { ...get().confirm, open: false } }),

  setSearchOpen: (searchOpen) => set({ searchOpen }),

  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

  setSettingsSection: (settingsSection) => {
    localStorage.setItem(SETTINGS_SECTION_KEY, settingsSection);
    set({ settingsSection });
  },

  setCommandOpen: (commandOpen) => set({ commandOpen }),

  setQuickOpen: (quickOpen) => set({ quickOpen }),

  setFocusMode: (focusMode) => set({ focusMode }),

  toggleFocusMode: () => set((state) => ({ focusMode: !state.focusMode })),

  requestDocPick: (docPick) => set({ docPick }),

  cancelDocPick: () => set({ docPick: null }),

  setOutlineOpen: (outlineOpen) => {
    localStorage.setItem(OUTLINE_KEY, outlineOpen ? "1" : "0");
    set({ outlineOpen });
  },

  setFindOpen: (findOpen) => set({ findOpen }),

  setFindSeed: (findSeed) => set({ findSeed }),

  toggleOutline: () => {
    const next = !get().outlineOpen;
    localStorage.setItem(OUTLINE_KEY, next ? "1" : "0");
    set({ outlineOpen: next });
  },

  openHistory: (historyDocId) => set({ historyDocId }),

  closeHistory: () => set({ historyDocId: null }),

  notify: (text, options) => {
    noticeSeq += 1;
    const notice: Notice = {
      id: noticeSeq,
      text,
      tone: options?.tone ?? "info",
      actionLabel: options?.actionLabel,
      action: options?.action,
    };
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    set({ notice });
    const timeout = options?.timeout ?? 4500;
    if (timeout > 0) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        // a newer notice must not be removed by an older timer
        if (get().notice?.id === notice.id) set({ notice: null });
      }, timeout);
    }
  },

  dismissNotice: () => {
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    set({ notice: null });
  },
}));

export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode !== "system") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Document body typography is driven by two CSS variables on <html>. */
export function applyFontSize(px: number) {
  const root = document.documentElement;
  root.style.setProperty("--doc-font-size", `${px}px`);
  root.style.setProperty("--doc-title-size", `${Math.round(px * 2)}px`);
}

export function applyFont(role: "doc" | "ui" | "title", font: DocFontId) {
  document.documentElement.style.setProperty(`--font-${role}`, DOC_FONT_STACKS[font]);
}

export function applyTheme(mode: ThemeMode) {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  root.dataset.scheme = useUi.getState().scheme;
  delete root.dataset.palette;
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;
}
