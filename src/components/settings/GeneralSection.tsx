import { Check, Languages, PanelsTopLeft } from "lucide-react";
import { LOCALE_LABELS, LOCALES, useT } from "@/i18n";
import { useUi } from "@/store/ui";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/**
 * Application-level preferences: interface language and optional workspace
 * behavior. The section exists so future global switches do not need a new
 * sidebar entry.
 */
export function GeneralSection() {
  const t = useT();
  const locale = useUi((s) => s.locale);
  const setLocale = useUi((s) => s.setLocale);
  const tabs = useUi((s) => s.features.tabs);
  const setFeature = useUi((s) => s.setFeature);

  return (
    <div>
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
          {t("Language")}
        </div>
        <Languages className="size-4 text-muted-foreground" strokeWidth={1.8} />
      </div>

      <div className="mt-2 overflow-hidden rounded-lg border border-border">
        {LOCALES.map((option) => {
          const active = locale === option;
          return (
            <button
              key={option}
              onClick={() => setLocale(option)}
              aria-pressed={active}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] transition-colors",
                active ? "bg-brand-soft text-foreground" : "hover:bg-accent/60",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{LOCALE_LABELS[option]}</span>
              {active && <Check className="size-4 shrink-0 text-brand" />}
            </button>
          );
        })}
      </div>

      <div className="mt-6 border-t border-border/70 pt-4">
        <div className="flex items-center gap-2.5">
          <PanelsTopLeft className="size-4.5 shrink-0 text-muted-foreground" strokeWidth={1.7} />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-medium leading-tight">{t("Tabs")}</div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
              {t(
                "Open several documents in tabs. Off by default; only the active few editors stay in memory.",
              )}
            </p>
          </div>
          <Switch
            checked={tabs}
            onChange={(value) => setFeature("tabs", value)}
            label={t("Tabs")}
          />
        </div>
      </div>
    </div>
  );
}
