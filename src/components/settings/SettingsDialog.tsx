import { useEffect, useState } from "react";
import { MaintenanceSection } from "./MaintenanceSection";
import { RemoteSettingsBlocked, useRemoteSettingsBlocked } from "./RemoteSettingsBlocked";
import {
  Bot,
  Eraser,
  HardDrive,
  Info,
  NotebookPen,
  Waypoints,
  Settings2,
  Share2,
  SlidersHorizontal,
  Sun,
  X,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";
import { useUi } from "@/store/ui";
import { GeneralSection } from "./GeneralSection";
import { EditorSection } from "./EditorSection";
import { AgentSection } from "./AgentSection";
import { AppearanceSection } from "./AppearanceSection";
import { StorageSection } from "./StorageSection";
import { NotionSection } from "./NotionSection";
import { McpSection } from "./McpSection";
import { SharingSection } from "./SharingSection";
import { AboutSection } from "./AboutSection";

export type SettingsSectionId =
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

interface SectionDef {
  id: SettingsSectionId;
  /** English source text, translated when rendered */
  label: string;
  icon: LucideIcon;
  component: () => JSX.Element;
}

/**
 * Registry of settings pages. Adding a feature = adding one entry here plus a
 * section component; the dialog shell never needs to know about it.
 */
export const SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "general",
    label: "General",
    icon: Settings2,
    component: GeneralSection,
  },
  {
    id: "editor",
    label: "Editor",
    icon: SlidersHorizontal,
    component: EditorSection,
  },
  {
    id: "agent",
    label: "Agent",
    icon: Bot,
    component: AgentSection,
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: Sun,
    component: AppearanceSection,
  },
  {
    id: "storage",
    label: "Storage",
    icon: HardDrive,
    component: StorageSection,
  },
  {
    id: "notion",
    label: "Notion",
    icon: NotebookPen,
    component: NotionSection,
  },
  {
    id: "sharing",
    label: "Sharing",
    icon: Share2,
    component: SharingSection,
  },
  {
    id: "mcp",
    label: "MCP",
    icon: Waypoints,
    component: McpSection,
  },
  {
    id: "maintenance",
    label: "Maintenance",
    icon: Eraser,
    component: MaintenanceSection,
  },
  {
    id: "about",
    label: "About",
    icon: Info,
    component: AboutSection,
  },
];

export function SettingsDialog() {
  const t = useT();
  const open = useUi((s) => s.settingsOpen);
  const setOpen = useUi((s) => s.setSettingsOpen);
  const sectionId = useUi((s) => s.settingsSection);
  const setSection = useUi((s) => s.setSettingsSection);

  const blocked = useRemoteSettingsBlocked();
  const [query, setQuery] = useState("");
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  const groups = [
    { name: t("Preferences"), ids: ["general", "appearance", "editor"] },
    { name: t("Data and sync"), ids: ["storage", "sharing", "notion"] },
    { name: t("AI and extensions"), ids: ["agent", "mcp"] },
    { name: "Novion", ids: ["maintenance", "about"] },
  ];
  const hints: Record<SettingsSectionId, string[]> = {
    general: [t("Language"), t("Tabs")], appearance: [t("Mode"), t("App font"), t("Body text size")],
    editor: [t("Version history limit")], storage: ["iCloud", t("Data location")],
    sharing: ["LAN", "Wi-Fi"], notion: [t("Automatic sync")], agent: [t("Model providers"), t("API key")],
    mcp: [t("Local MCP server")], maintenance: [t("Trash")], about: [t("Automatic updates")],
  };
  const filtered = groups.map(group => ({
    ...group, sections: SETTINGS_SECTIONS.filter(s => group.ids.includes(s.id) &&
      [s.label, t(s.label), group.name, ...hints[s.id]].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
      .sort((a, b) => group.ids.indexOf(a.id) - group.ids.indexOf(b.id)),
  })).filter(group => group.sections.length);
  const active =
    SETTINGS_SECTIONS.find((s) => s.id === sectionId) ?? SETTINGS_SECTIONS[0];
  const ActiveSection = active.component;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="h-[min(620px,88vh)] w-[min(820px,calc(100vw-32px))] overflow-hidden p-0">
        <DialogTitle className="sr-only">{t("Settings")}</DialogTitle>
        <div className="flex h-full min-h-0">
          <nav
            className="scroller flex w-[clamp(140px,24vw,196px)] shrink-0 flex-col overflow-y-auto border-r border-border/70 bg-sidebar p-2"
          >
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder={t("Search")}
              aria-label={t("Search")} className="selectable mb-1 h-8 w-full shrink-0 rounded-lg border border-border bg-background px-2 text-[13px] outline-none focus:border-brand" />
            {!filtered.length && <p className="p-2 text-xs text-muted-foreground">{t("No matches")}</p>}
            {filtered.map(group => <div key={group.name}>
              <h3 className="px-2 pb-1 pt-3 text-[11px] font-medium tracking-wide text-muted-foreground">{group.name}</h3>
              {group.sections.map((section) => {
                const isActive = section.id === active.id;
                return (
                  <button
                    key={section.id}
                    onClick={() => setSection(section.id)}
                    className={cn(
                      "relative flex h-9 w-full items-center gap-2 rounded-md px-2 text-[13px] transition-colors",
                      isActive
                        ? "bg-brand-soft text-foreground"
                        : "text-foreground/75 hover:bg-accent/60",
                    )}
                    aria-current={isActive}
                  >
                    {isActive && (
                      <span className="absolute inset-y-[7px] left-0 w-[2px] rounded-full bg-brand" />
                    )}
                    <section.icon
                      className={cn("size-4", isActive ? "text-brand" : "text-muted-foreground")}
                      strokeWidth={1.8}
                    />
                    <span className="truncate">{t(section.label)}</span>
                  </button>
                );
              })}
            </div>)}
          </nav>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center justify-between border-b border-border/70 px-5 py-2.5">
              <div className="min-w-0 text-[13.5px] font-medium leading-tight">
                {t(active.label)}
              </div>
              <DialogClose asChild>
                <Button size="iconSm" variant="ghost" aria-label={t("Close settings")}>
                  <X className="size-4" />
                </Button>
              </DialogClose>
            </div>

            <div key={active.id} className="scroller scroll-pane min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {blocked && active.id === "maintenance" ? <RemoteSettingsBlocked /> : <ActiveSection />}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
