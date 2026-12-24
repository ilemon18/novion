import { isImeKey } from "@/lib/use-ime-safe-input";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  Loader2,
  MessageSquarePlus,
  Send,
  Settings2,
  Sparkles,
  Square,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api, errorMessage, type AgentToolUpdate } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useAgent, type AgentUiMessage } from "@/store/agent";
import { useRemote } from "@/store/remote";
import { useUi } from "@/store/ui";
import { useWorkspace } from "@/store/workspace";

function MessageText({ text }: { text: string }) {
  const parts = text.split(/(```[\s\S]*?```)/g).filter(Boolean);
  return (
    <div className="space-y-2 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed">
      {parts.map((part, index) => {
        const match = part.match(/^```([^\n]*)\n?([\s\S]*?)```$/);
        if (match) {
          return (
            <pre
              key={index}
              className="scroller overflow-x-auto rounded-md border border-border/70 bg-muted/55 p-2 font-mono text-[11.5px] leading-relaxed"
            >
              <code>{match[2].replace(/\n$/, "")}</code>
            </pre>
          );
        }
        return <span key={index}>{part}</span>;
      })}
    </div>
  );
}

function ToolCard({
  tool,
  runId,
}: {
  tool: AgentToolUpdate;
  runId: string | null;
}) {
  const t = useT();
  const resolve = useAgent((s) => s.resolveTool);
  const pending = tool.status === "pending";
  const running = tool.status === "running";
  const rejected = tool.status === "rejected";
  const failed = tool.status === "failed";
  const args = JSON.stringify(tool.arguments ?? {}, null, 2);
  return (
    <div
      className={cn(
        "mt-2 rounded-lg border px-2.5 py-2 text-[11.5px]",
        pending ? "border-amber-500/35 bg-amber-500/5" : "border-border/70 bg-muted/25",
      )}
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground/85">
        {pending || running ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-amber-600" />
        ) : rejected || failed ? (
          <XCircle className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Check className="size-3.5 shrink-0 text-emerald-600" />
        )}
        <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{tool.name.replaceAll("_", " ")}</span>
        <span className="shrink-0 text-[10px] uppercase tracking-[0.05em] text-muted-foreground">
          {pending ? t("Needs approval") : running ? t("Running") : rejected ? t("Rejected") : failed ? t("Failed") : t("Done")}
        </span>
      </div>
      {pending && (
        <>
          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-background/70 p-1.5 font-mono text-[10.5px] text-muted-foreground">
            {args}
          </pre>
          <div className="mt-2 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => void resolve(tool.callId, false)}>
              {t("Reject")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={!runId}
              onClick={() => void resolve(tool.callId, true)}
            >
              {t("Approve")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function MessageRow({ message, runId }: { message: AgentUiMessage; runId: string | null }) {
  const user = message.role === "user";
  return (
    <div className={cn("flex", user ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[92%] rounded-xl px-3 py-2",
          user ? "bg-brand text-white" : "border border-border/70 bg-background/65",
        )}
      >
        {!user && (
          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground">
            <Bot className="size-3.5" />
            Agent
          </div>
        )}
        {message.text ? <MessageText text={message.text} /> : message.streaming && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        {message.tools?.map((tool) => (
          <ToolCard key={tool.callId} tool={tool} runId={runId} />
        ))}
        {message.streaming && message.text && (
          <span className="ml-0.5 inline-block h-3 w-1 animate-pulse rounded bg-brand align-middle" />
        )}
        {message.error && <div className="mt-1.5 text-[11.5px] text-destructive">{message.error}</div>}
      </div>
    </div>
  );
}

function AgentResizer({ width }: { width: number }) {
  const setWidth = useUi((s) => s.setAgentWidth);
  const state = useRef({ x: 0, width, active: false });
  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (!state.current.active) return;
      setWidth(state.current.width + state.current.x - event.clientX);
    };
    const up = () => {
      state.current.active = false;
      document.body.style.cursor = "";
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.style.cursor = "";
    };
  }, [setWidth]);
  return (
    <div
      data-no-window-drag
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        state.current = { x: event.clientX, width, active: true };
        document.body.style.cursor = "col-resize";
      }}
      className="absolute -left-[3px] top-0 z-40 h-full w-[6px] cursor-col-resize"
    >
      <div className="mx-auto h-full w-px bg-transparent transition-colors hover:bg-border" />
    </div>
  );
}

const SUGGESTIONS = [
  "Summarize the current note",
  "Find related notes",
  "Turn the current note into an outline",
] as const;

export function AgentSidebar() {
  const t = useT();
  const view = useAgent((s) => s.view);
  const messages = useAgent((s) => s.messages);
  const runId = useAgent((s) => s.runId);
  const sending = useAgent((s) => s.sending);
  const loading = useAgent((s) => s.loading);
  const error = useAgent((s) => s.error);
  const send = useAgent((s) => s.send);
  const stop = useAgent((s) => s.stop);
  const clear = useAgent((s) => s.clear);
  const loadView = useAgent((s) => s.loadView);
  const remote = useRemote((s) => !!s.status?.connected);
  const width = useUi((s) => s.agentWidth);
  const tabsEnabled = useUi((s) => s.features.tabs);
  const close = useUi((s) => s.setAgentOpen);
  const askConfirm = useUi((s) => s.askConfirm);
  const openSettings = useUi((s) => s.setSettingsOpen);
  const setSettings = useUi((s) => s.setSettingsSection);
  const selectedDocId = useWorkspace((s) =>
    s.selectedId && s.nodes[s.selectedId]?.kind === "doc" ? s.selectedId : null,
  );
  const rootPath = useWorkspace((s) => s.rootPath);
  const [text, setText] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadView();
  }, [loadView]);

  useEffect(() => {
    setText("");
  }, [rootPath]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages]);

  const modelOptions = useMemo(() => {
    if (!view) return [];
    return view.providers.flatMap((provider) => {
      const models = Array.from(new Set([
        ...provider.models,
        ...(provider.defaultModel ? [provider.defaultModel] : []),
      ]));
      return models.map((model) => ({ provider, model }));
    });
  }, [view]);

  const submit = () => {
    const value = text.trim();
    if (!value || sending || runId) return;
    setText("");
    void send(value, selectedDocId).then((accepted) => {
      if (!accepted) setText((current) => current || value);
    });
  };

  const chooseModel = async (value: string) => {
    const separator = value.indexOf("::");
    if (separator < 1) return;
    try {
      await api.agentSetDefaultModel(value.slice(0, separator), value.slice(separator + 2));
      await loadView();
    } catch (err) {
      useUi.getState().notify(errorMessage(err), { tone: "error" });
    }
  };

  const newChat = () => {
    if (!messages.length) return;
    askConfirm({
      title: t("Start a new conversation?"),
      description: t("This clears the local Agent conversation for this workspace."),
      confirmLabel: t("New conversation"),
      destructive: true,
      onConfirm: () => void clear(),
    });
  };

  const goConfigure = () => {
    setSettings("agent");
    openSettings(true);
  };

  const selectedValue = view?.defaultProviderId && view.defaultModel
    ? `${view.defaultProviderId}::${view.defaultModel}`
    : "";

  return (
    <aside
      className="relative z-30 flex h-full max-w-[35vw] shrink-0 flex-col border-l border-border/70 bg-background max-[1040px]:absolute max-[1040px]:right-0 max-[1040px]:z-40 max-[1040px]:max-w-[90vw] max-[1040px]:shadow-dialog"
      style={{ width }}
      aria-label={t("Agent")}
    >
      <AgentResizer width={width} />
      <div
        className={cn(
          "flex shrink-0 items-center gap-1.5 border-b border-border/70 px-3",
          tabsEnabled ? "h-9" : "h-[42px]",
        )}
      >
        <Bot className="size-4 shrink-0 text-brand" strokeWidth={1.9} />
        <span className="shrink-0 text-[12.5px] font-medium">{t("Agent")}</span>
        <select
          value={selectedValue}
          disabled={remote || !modelOptions.length}
          onChange={(event) => void chooseModel(event.target.value)}
          aria-label={t("Agent model")}
          className="mx-1 h-7 min-w-0 flex-1 truncate rounded-md border border-border/70 bg-background px-1.5 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
        >
          {!modelOptions.length && <option value="">{t("No model configured")}</option>}
          {modelOptions.map(({ provider, model }) => (
            <option key={`${provider.id}::${model}`} value={`${provider.id}::${model}`}>
              {provider.name} · {model}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={newChat}
          disabled={!messages.length || !!runId || sending}
          aria-label={t("New conversation")}
          title={t("New conversation")}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <MessageSquarePlus className="size-4" />
        </button>
        <button
          type="button"
          onClick={() => close(false)}
          aria-label={t("Close Agent")}
          title={t("Close Agent")}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      {remote ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <Bot className="size-7 text-muted-foreground/50" />
          <div className="text-[12.5px] font-medium">{t("Agent is unavailable for remote workspaces")}</div>
          <p className="text-[11.5px] leading-relaxed text-muted-foreground">
            {t("Disconnect from the shared workspace to use your local notes and model providers.")}
          </p>
        </div>
      ) : (
        <>
          <div ref={listRef} className="scroller scroll-pane min-h-0 flex-1 overflow-y-auto p-3">
            {loading ? (
              <div className="flex h-full items-center justify-center text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
              </div>
            ) : !modelOptions.length ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-5 text-center">
                <Sparkles className="size-7 text-brand/70" />
                <div className="text-[13px] font-medium">{t("Connect a model to start chatting")}</div>
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                  {t("Novion can scan API key environment variables and local Ollama, LM Studio, vLLM or llama.cpp services.")}
                </p>
                <Button size="sm" variant="outline" className="mt-1" onClick={goConfigure}>
                  <Settings2 className="size-3.5" /> {t("Configure Agent")}
                </Button>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-3 text-center">
                <div className="flex size-10 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <Bot className="size-5" />
                </div>
                <div>
                  <div className="text-[13px] font-medium">{t("Ask about your notes")}</div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
                    {t("The Agent reads and edits notes only through Novion's MCP tools. Changes always ask first.")}
                  </p>
                </div>
                <div className="grid w-full gap-1.5">
                  {SUGGESTIONS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      onClick={() => void send(t(suggestion), selectedDocId)}
                      className="rounded-lg border border-border/70 px-2.5 py-2 text-left text-[11.5px] text-foreground/80 transition-colors hover:bg-accent/60 hover:text-foreground"
                    >
                      {t(suggestion)}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {messages.map((message) => (
                  <MessageRow key={message.id} message={message} runId={runId} />
                ))}
              </div>
            )}
          </div>

          {(error || (sending && !runId)) && (
            <div className="mx-3 mb-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive">
              {error ?? t("Starting Agent…")}
            </div>
          )}

          <div className="shrink-0 border-t border-border/70 p-2.5">
            <div className="rounded-xl border border-border/80 bg-background p-2 shadow-sm focus-within:border-brand/45">
              <textarea
                value={text}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeKey(event.nativeEvent)) return;
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
                  }
                }}
                rows={2}
                placeholder={modelOptions.length ? t("Ask Novion Agent…") : t("Configure a model first")}
                disabled={!modelOptions.length}
                className="max-h-36 min-h-[42px] w-full resize-none bg-transparent px-1 py-0.5 text-[12.5px] leading-relaxed outline-none placeholder:text-muted-foreground/55 disabled:opacity-50"
              />
              <div className="mt-1 flex items-center justify-between">
                <button
                  type="button"
                  onClick={goConfigure}
                  className="flex items-center gap-1 rounded px-1.5 py-1 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Settings2 className="size-3.5" /> {t("Agent settings")}
                </button>
                {runId || sending ? (
                  <Button size="iconSm" variant="ghost" onClick={() => void stop()} aria-label={t("Stop Agent")}>
                    <Square className="size-3.5 fill-current" />
                  </Button>
                ) : (
                  <Button
                    size="iconSm"
                    variant="default"
                    disabled={!text.trim() || !modelOptions.length}
                    onClick={submit}
                    aria-label={t("Send message")}
                  >
                    <Send className="size-3.5" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

export function AgentRail() {
  const t = useT();
  const open = useUi((s) => s.setAgentOpen);
  return (
    <div className="w-10 shrink-0 border-l border-border/70 bg-background">
      <button
        type="button"
        onClick={() => open(true)}
        aria-label={t("Open Agent")}
        title={t("Open Agent")}
        className="relative z-30 flex h-11 w-full cursor-pointer items-center justify-center rounded-md text-brand hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Bot aria-hidden="true" className="size-5" strokeWidth={1.9} />
      </button>
    </div>
  );
}
