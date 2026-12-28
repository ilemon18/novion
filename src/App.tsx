import { MoveDialog } from "@/components/sidebar/MoveDialog";
import { RecoveryDialog } from "@/components/RecoveryDialog";
import { HistoryButtons } from "@/components/HistoryButtons";
import { isImeKey } from "@/lib/use-ime-safe-input";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CheckCircle2, Info, PanelLeft, TriangleAlert, X } from "lucide-react";
import { Sidebar } from "@/components/sidebar/Sidebar";
import { AgentButton, AgentSidebar } from "@/components/agent/AgentSidebar";
import { EmptyState } from "@/components/EmptyState";
import { UnsavedDialog } from "@/components/UnsavedDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { RemoteBadge } from "@/components/RemoteBadge";
import { StorageUnavailable } from "@/components/StorageUnavailable";
import { SearchDialog } from "@/components/SearchDialog";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { SettingsDialog } from "@/components/settings/SettingsDialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/store/workspace";
import { useStorage } from "@/store/storage";
import { useRemote } from "@/store/remote";
import { startUpdateWatcher } from "@/store/update";
import { startNotionAutoSyncWatcher } from "@/lib/notion-auto-sync";
import { initAgentEvents, useAgent } from "@/store/agent";
import { importDroppedFiles, isImportableFile } from "@/lib/import-actions";
import { applyTheme, useUi } from "@/store/ui";
import { installLongPressWindowDrag } from "@/lib/window-drag";
import { formatShortcut, isWindows } from "@/lib/platform";
import { isTypingTarget, matchBinding } from "@/lib/keybindings";
import { closeActiveTab } from "@/lib/tab-actions";
import { api, errorMessage } from "@/lib/tauri";
import { saveQueue, transitionActive, withSavedWorkspace } from "@/lib/save-scheduler";
import { t, useT } from "@/i18n";

// the editor (tiptap) is a separate chunk; the shell paints first
const DocView = lazy(() => import("@/components/editor/DocView"));
const DocTabHost = lazy(() => import("@/components/editor/tabs/DocTabHost"));
// the command palette and its icon set only load the first time ⌘⇧P is used
const CommandPalette = lazy(() =>
  import("@/components/CommandPalette").then((module) => ({ default: module.CommandPalette })),
);

export default function App() {
  useT();
  const init = useWorkspace((s) => s.init);
  const ready = useWorkspace((s) => s.ready);
  // the id of the open document, or null: a scalar selector, so switching
  // between two documents does not re-render the shell for unrelated changes
  const selectedDocId = useWorkspace((s) =>
    s.selectedId && s.nodes[s.selectedId]?.kind === "doc" ? s.selectedId : null,
  );
  const error = useWorkspace((s) => s.error);
  const setError = useWorkspace((s) => s.setError);
  const theme = useUi((s) => s.theme);
  const historyEnabled = useUi((s) => s.features.history);
  const tabsEnabled = useUi((s) => s.features.tabs);
  const notice = useUi((s) => s.notice);
  const dismissNotice = useUi((s) => s.dismissNotice);
  const commandOpen = useUi((s) => s.commandOpen);
  const focusMode = useUi((s) => s.focusMode);
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const agentEnabled = useUi((s) => s.features.agent);
  const agentOpen = useUi((s) => s.agentOpen);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const rootPath = useWorkspace((s) => s.rootPath);
  const fatal = useWorkspace((s) => s.fatal);
  const notify = useUi((s) => s.notify);
  const remoteConnected = useRemote((s) => !!s.status?.connected);

  const booted = useRef(false);
  const agentRootRef = useRef<string | null>(null);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void useRemote.getState().load();
    void init();
    // one silent GitHub check per launch: the header button only appears when
    // there really is a newer release
    startUpdateWatcher();
    startNotionAutoSyncWatcher();
  }, [init]);

  useEffect(() => {
    void initAgentEvents();
  }, []);

  useEffect(() => {
    if (!rootPath) return;
    const previous = agentRootRef.current;
    agentRootRef.current = rootPath;
    if (previous && previous !== rootPath) {
      const agent = useAgent.getState();
      if (agent.runId || agent.sending) void agent.stop();
    }
  }, [rootPath]);

  useEffect(() => {
    if (!agentEnabled || !rootPath || remoteConnected) return;
    void useAgent.getState().loadView();
    void useAgent.getState().loadChat();
  }, [agentEnabled, remoteConnected, rootPath]);


  useEffect(() => {
    if (!remoteConnected) return;
    const agent = useAgent.getState();
    if (agent.runId || agent.sending) void agent.stop();
  }, [remoteConnected]);

  useEffect(() => {
    if (!remoteConnected) return;
    const timer = window.setInterval(() => void useRemote.getState().ping(), 10_000);
    return () => window.clearInterval(timer);
  }, [remoteConnected]);

  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  // the UI owns this preference: mirror it into the backend at boot and on every
// toggle, so saves stop (or resume) writing snapshots immediately
  useEffect(() => {
    let alive = true;
    void api
      .getHistoryEnabled()
      .then((current) => {
        if (!alive || current === historyEnabled) return;
        return api.setHistoryEnabled(historyEnabled);
      })
      .catch(() => {
        // an older backend without the flag: saves keep their old behaviour
      });
    return () => {
      alive = false;
    };
  }, [historyEnabled]);

  // Long-press dragging only exists to compensate for the macOS overlay title
  // bar; Windows and Linux draw a real title bar, so installing it there would
  // just fight the window manager.
  useEffect(() => {
    if (isWindows) return;
    const uninstall = installLongPressWindowDrag();
    return uninstall;
  }, []);

  // warm the storage probe once at boot: the settings dialog then opens with
  // zero IPC / state churn during its entrance animation
  useEffect(() => {
    void useStorage.getState().load();
  }, []);

  // macOS Cmd+W is owned by the native menu because NSMenu handles key
  // equivalents before the webview. The menu emits this event instead of
  // closing the window, and this listener reuses the palette's close action.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("novion:close-tab", () => closeActiveTab())
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {
        // A plain browser preview has no Tauri event bridge.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // every application shortcut comes from one registry (see lib/keybindings.ts)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (transitionActive() || isImeKey(event)) return;
      const binding = matchBinding(event);
      if (!binding) return;
      // a shortcut that has nothing to act on must not swallow the keystroke
      if (binding.available && !binding.available()) return;
      // inside the editor / a text field the native behaviour wins
      if (binding.skipWhileTyping && isTypingTarget()) return;
      event.preventDefault();
      binding.run();
    };
    const flush = () => { void saveQueue.flushAll().catch(() => setUnsaved(true)); };
    window.addEventListener("novion:flush", flush);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("novion:flush", flush);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  /**
   * Another device (through iCloud) can add, rename or remove notes while this
   * window is open. The tree is re-read when `workspace.json` changes; the
   * store's diffing makes an unchanged read a no-op, so our own writes never
   * cause a re-render loop here.
   */
  useEffect(() => {
    let alive = true;
    let stamp = 0;
    const tick = async () => {
      try {
        if (transitionActive() || !rootPath) return;
        const next = await api.workspaceStamp();
        if (!alive) return;
        if (stamp === 0) {
          stamp = next;
          return;
        }
        if (next === stamp) return;
        stamp = next;
        const ws = await api.ensure();
        if (alive && !transitionActive() && rootPath === useWorkspace.getState().rootPath) useWorkspace.getState().apply(ws);
      } catch {
        /* a transient read failure just waits for the next tick */
      }
    };
    const timer = window.setInterval(() => void tick(), 9000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [rootPath]);

  /**
   * Dropping `.md` / `.json` files anywhere imports them into the folder that is
   * selected in the sidebar; images keep going to the editor's own drop handler.
   * Capture phase + stopPropagation, so a note dropped on the sidebar does not
   * also start a tree drag.
   */
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      const items = Array.from(event.dataTransfer?.items ?? []);
      if (!items.some((item) => item.kind === "file")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };

    const onDrop = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isImportableFile);
      if (!files.length) return; // images: leave them to the editor
      event.preventDefault();
      event.stopPropagation();
      if (!transitionActive()) void importDroppedFiles(files).catch(err => notify(errorMessage(err), { tone: "error" }));
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop, true);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop, true);
    };
  }, []);

  const [unsaved, setUnsaved] = useState(false);
  useEffect(() => {
    const warn = () => notify(t("Draft recovery storage unavailable"), { tone: "error" });
    window.addEventListener("novion:draft-error", warn);
    return () => window.removeEventListener("novion:draft-error", warn);
  }, [notify]);

  // Flush pending autosaves before the window disappears. If a write cannot
  // finish, keep the window open so the user can retry instead of losing the
  // last edit silently.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (transitionActive()) return event.preventDefault();
        if (!saveQueue.hasPending()) return;
        event.preventDefault();
        try {
          await withSavedWorkspace(() => getCurrentWindow().destroy(), 2000);
        } catch (err) {
          if (saveQueue.hasPending()) setUnsaved(true);
          else notify(errorMessage(err), { tone: "error", timeout: 7000 });
        }
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {
        // A plain browser preview has no Tauri window bridge.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [notify]);

  const showAgent = agentEnabled && !focusMode && !fatal;
  const showAgentButton = showAgent && !agentOpen;

  return (
    <TooltipProvider delayDuration={400} skipDelayDuration={200}>
      <div className={cn(
        "flex h-full w-full overflow-hidden bg-sidebar",
        tabsEnabled
          ? "[--titlebar-height:2.25rem] [--titlebar-inset:0.25rem]"
          : "[--titlebar-height:42px] [--titlebar-inset:0px]",
      )}>
        {sidebarOpen && !fatal && !focusMode && <Sidebar />}
        <main
          className={cn(
            "relative flex min-w-0 flex-1 flex-col",
            focusMode || fatal ? "bg-background" : !tabsEnabled && "workspace-page",
            showAgentButton && "[--agent-space:36px]",
            "[--titlebar-center:calc((var(--titlebar-height)+var(--titlebar-inset))/2)]",
          )}
        >
          {showAgentButton && <AgentButton />}
          {remoteConnected && !selectedDocId && (
            <div className="absolute right-[calc(0.75rem+var(--agent-space,0px))] top-[var(--titlebar-center)] -translate-y-1/2 z-30" data-no-window-drag>
              <RemoteBadge />
            </div>
          )}
          {/* With the rail collapsed there has to be a way back in that does not
              depend on knowing the shortcut. It sits in the title-bar strip so
              it never covers the top of the document — and to the *right* of the
              macOS traffic lights: the overlay title bar puts them at the very
              leading edge, where the button used to end up underneath the native
              close/zoom controls (invisible, and clicking it closed the window). */}
          {!sidebarOpen && !focusMode && (
            <div
              className={cn("absolute top-[var(--titlebar-center)] -translate-y-1/2 z-40 flex items-center", isWindows ? "left-2" : "left-[84px]")}
              data-no-window-drag
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="iconSm"
                    variant="ghost"
                    onClick={toggleSidebar}
                    aria-label={t("Expand sidebar")}
                    className="rounded-md text-muted-foreground/75 hover:bg-accent hover:text-foreground"
                  >
                    <PanelLeft className="size-4.5" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t("Expand sidebar")} {formatShortcut("⌘⇧\\")}</TooltipContent>
              </Tooltip>
              {!selectedDocId && <HistoryButtons />}
            </div>
          )}
          {fatal ? (
            <StorageUnavailable />
          ) : !ready ? (
            <div className="mx-auto w-full max-w-[860px] space-y-3 px-8 pt-[42px]">
              <Skeleton className="h-8 w-56" />
              <Skeleton className="h-4 w-[70%]" />
              <Skeleton className="h-4 w-[55%]" />
            </div>
          ) : tabsEnabled ? (
            <Suspense
              fallback={
                <div className="mx-auto w-full max-w-[860px] space-y-3 px-8 pt-[42px]">
                  <Skeleton className="h-8 w-56" />
                  <Skeleton className="h-4 w-[70%]" />
                </div>
              }
            >
              <DocTabHost docId={selectedDocId} />
            </Suspense>
          ) : selectedDocId ? (
            <Suspense
              fallback={
                <div className="mx-auto w-full max-w-[860px] space-y-3 px-8 pt-[42px]">
                  <Skeleton className="h-8 w-56" />
                  <Skeleton className="h-4 w-[70%]" />
                </div>
              }
            >
              <DocView key={`${selectedDocId}:${rootPath}`} docId={selectedDocId} />
            </Suspense>
          ) : (
            <EmptyState />
          )}
        </main>

        {showAgent && agentOpen && <AgentSidebar />}

        <ConfirmDialog />
        {ready && rootPath && !fatal && <RecoveryDialog key={rootPath} root={rootPath} />}
        {unsaved && <UnsavedDialog onClose={() => setUnsaved(false)} />}
        <MoveDialog />
        <SearchDialog />
        <QuickSwitcher />
        {commandOpen && (
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        )}
        <SettingsDialog />

        {/* All transient messages share one top-centred stack: a notice and an
            error can then never overlap, every row is vertically centred, and
            nothing covers the bottom of the document while it is being read.
            The stack sits above the dialog layer (portalled, z-50) on purpose:
            a message about what just happened has to stay readable while the
            settings drawer is open, so it gets its own layer at z-[60]. */}
        {(notice || error) && (
          <div className="pointer-events-none fixed inset-x-0 top-3 z-[60] flex flex-col items-center gap-2 px-4">
            {notice && (
              <div
                key={notice.id}
                className={cn(
                  "anim-pop pointer-events-auto flex max-w-[min(560px,90vw)] items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-[12.5px] shadow-popover",
                  notice.tone === "error" && "border-destructive/35",
                  notice.tone === "success" && "border-success/35",
                  notice.tone === "info" && "border-border",
                )}
              >
                <span className="flex size-4.5 shrink-0 items-center justify-center">
                  {notice.tone === "error" ? (
                    <TriangleAlert className="size-4 text-destructive" />
                  ) : notice.tone === "success" ? (
                    <CheckCircle2 className="size-4 text-success" />
                  ) : (
                    <Info className="size-4 text-brand" />
                  )}
                </span>
                <span className="min-w-0 flex-1 break-words leading-snug">{notice.text}</span>
                {notice.actionLabel && notice.action && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="shrink-0"
                    onClick={() => {
                      notice.action?.();
                      dismissNotice();
                    }}
                  >
                    {notice.actionLabel}
                  </Button>
                )}
                <Button
                  size="iconSm"
                  variant="ghost"
                  onClick={dismissNotice}
                  aria-label={t("Dismiss")}
                  className="-mr-1 shrink-0"
                >
                  <X className="size-4" />
                </Button>
              </div>
            )}

            {error && (
              <div className="anim-pop pointer-events-auto flex max-w-[min(560px,90vw)] items-center gap-2 rounded-lg border border-destructive/35 bg-popover px-3 py-2 text-[12.5px] shadow-popover">
                <span className="flex size-4.5 shrink-0 items-center justify-center text-destructive">
                  <TriangleAlert className="size-4" />
                </span>
                <span className="min-w-0 flex-1 break-words leading-snug">{error}</span>
                <Button
                  size="iconSm"
                  variant="ghost"
                  onClick={() => setError(null)}
                  aria-label={t("Dismiss")}
                  className="-mr-1 shrink-0"
                >
                  <X className="size-4" />
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Window drag strip under the macOS overlay title bar. Kept at z-20 so
            the outline panel (z-30) can sit above it: its header lives in this
            strip and its close button has to stay clickable. Windows draws its
            own title bar, so the strip would only cover content there. */}
        {!isWindows && (
          <div data-tauri-drag-region className="fixed inset-x-0 top-0 z-20 h-7" />
        )}
      </div>
    </TooltipProvider>
  );
}
