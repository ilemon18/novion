import { schemes } from "@/lib/themes";
import { Monitor, Moon, Sun } from "lucide-react";
import {
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  useUi,
  type DocFontId,
  type ThemeMode,
} from "@/store/ui";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

const MODES: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

/** Order matches `DOC_FONT_IDS`; labels go through `t()` at render time. */
const DOC_FONTS: { id: DocFontId; label: string }[] = [
  { id: "system", label: "System default" },
  { id: "inter", label: "Inter" },
  { id: "plex", label: "IBM Plex Sans" },
  { id: "serif", label: "Source Serif" },
  { id: "literata", label: "Literata" },
  { id: "newsreader", label: "Newsreader" },
  { id: "merriweather", label: "Merriweather" },
  { id: "mono", label: "JetBrains Mono" },
];

export function AppearanceSection() {
  const t = useT();
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const fontSize = useUi((s) => s.fontSize);
  const setFontSize = useUi((s) => s.setFontSize);
  const scheme = useUi(s => s.scheme);
  const setScheme = useUi(s => s.setScheme);
  const uiFont = useUi(s => s.uiFont);
  const setUiFont = useUi(s => s.setUiFont);
  const titleFont = useUi(s => s.titleFont);
  const setTitleFont = useUi(s => s.setTitleFont);
  const docFont = useUi((s) => s.docFont);
  const setDocFont = useUi((s) => s.setDocFont);

  return (
    <div>
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
          {t("Mode")}
        </div>
        <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
          {MODES.map((mode) => {
            const active = theme === mode.value;
            return (
              <button
                key={mode.value}
                onClick={() => setTheme(mode.value)}
                aria-pressed={active}
                className={cn(
                  "flex h-6 items-center gap-1 rounded px-2 text-[11.5px] transition-colors",
                  active
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <mode.icon className="size-4" strokeWidth={1.9} />
                {t(mode.label)}
              </button>
            );
          })}
        </div>
      </div>

      <fieldset className="mt-5">
        <legend className="text-xs font-medium">{t("Color theme")}</legend>
        <div className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(84px,1fr))] gap-2">
          {schemes.map(name => (
            <button key={name} aria-pressed={scheme === name} onClick={() => setScheme(name)}
              className="rounded-xl border border-border p-1 text-xs hover:bg-muted aria-pressed:border-brand aria-pressed:font-semibold">
              <span data-scheme={name} className="mb-1 flex h-12 gap-1 rounded-lg bg-sidebar p-1.5">
                <span className="mt-1 h-1.5 w-1/4 rounded bg-brand" />
                <span className="flex-1 rounded bg-background p-2 shadow-sm">
                  <span className="block h-1 w-2/3 rounded bg-brand" />
                  <span className="mt-1 block h-0.5 rounded bg-foreground/30" />
                </span>
              </span>
              {name}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="mt-5 space-y-3 border-t border-border pt-4">
        {([
          [t("App font"), uiFont, setUiFont, "font-sans"],
          [t("Title font"), titleFont, setTitleFont, "[font-family:var(--font-title)]"],
          [t("Body font"), docFont, setDocFont, "[font-family:var(--font-doc)]"],
        ] as const).map(([label, font, change, preview]) => (
          <label key={label} className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="flex-1">{label}</span>
            <span aria-hidden className={cn("text-lg", preview)}>Aa 文</span>
            <select aria-label={label} value={font} onChange={e => change(e.target.value as DocFontId)}
              className="h-8 max-w-full rounded-lg border border-input bg-background px-2">
              {DOC_FONTS.map(option => <option key={option.id} value={option.id}>{t(option.label)}</option>)}
            </select>
          </label>
        ))}
      </div>

      <div className="mt-6 border-t border-border/70 pt-4">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {t("Body text size")}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-medium tabular-nums text-brand">{fontSize}px</span>
            {fontSize !== FONT_SIZE_DEFAULT && (
              <button
                onClick={() => setFontSize(FONT_SIZE_DEFAULT)}
                className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                {t("Reset")}
              </button>
            )}
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2.5">
          <span className="w-6 text-right text-[10.5px] tabular-nums text-muted-foreground">
            {FONT_SIZE_MIN}
          </span>
          <input
            type="range"
            min={FONT_SIZE_MIN}
            max={FONT_SIZE_MAX}
            step={1}
            value={fontSize}
            onChange={(e) => setFontSize(Number(e.target.value))}
            aria-label={t("Body text size")}
            className="h-1.5 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-muted outline-none [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-brand [&::-webkit-slider-thumb]:shadow-sm"
          />
          <span className="w-6 text-[10.5px] tabular-nums text-muted-foreground">
            {FONT_SIZE_MAX}
          </span>
        </div>

        <p
          className="mt-2.5 text-[length:var(--doc-font-size)] [font-family:var(--font-doc)] rounded-md bg-muted/50 px-2.5 py-2 leading-relaxed text-foreground/85"
        >
          {t("Preview text")}
        </p>
      </div>
    </div>
  );
}
