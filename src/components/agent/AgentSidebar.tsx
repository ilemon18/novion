import { ChangePreview } from "./ChangePreview";
import { applySelection } from "@/lib/agent-selection";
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
import { isTrashed, useWorkspace } from "@/store/workspace";

function Citation({ id }: { id: string }) {
  const t = useT();
  const source = useWorkspace(s => s.nodes[id]?.kind === "doc" && !isTrashed(s.nodes, id) ? s.nodes[id] : null);
  if (!source) return <span className="text-muted-foreground">[{t("Source unavailable")}]</span>;
  return <button type="button" onClick={() => useWorkspace.getState().reveal(id)}
    className="mx-0.5 max-w-full truncate rounded bg-brand-soft px-1.5 align-middle text-xs text-brand hover:underline">
    {source.name || t("Untitled")}
  </button>;
}

function MessageText({ text, sources = [] }: { text: string; sources?: string[] }) {
  const t = useT();
  const parts = text.split(/(```[\s\S]*?```)/g).filter(Boolean);
  return (
    <div className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[13px] leading-relaxed">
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
        return part.split("\n").map((line, row) => {
          const heading = /^#{1,4} +/.test(line);
          const content = line.replace(/^#{1,4} +/, "").replace(/^[-*] +/, "• ");
          return (
            <div key={`${index}-${row}`} className={cn("min-h-2", heading && "text-sm font-semibold")}>
              {content.split(/(\[\[doc:[a-zA-Z0-9_-]+\]\]|\*\*[^*]+\*\*|`[^`]+`)/g).map((token, i) =>
                i % 2 === 0 ? token : token.startsWith("[[doc:") ? (sources.includes(token.slice(6, -2))
                  ? <Citation key={i} id={token.slice(6, -2)} />
                  : <span key={i} className="text-muted-foreground">[{t("Source unavailable")}]</span>)
                  : token.startsWith("`")
                  ? <code key={i} className="rounded bg-background px-1 font-mono text-xs">{token.slice(1, -1)}</code>
                  : <strong key={i}>{token.slice(2, -2)}</strong>
              )}
            </div>
          );
        });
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
        pending ? "border-warning/60 bg-warning/10" : failed ? "border-destructive/50" : "border-border bg-background/60",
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
      {!pending && !running && (
        <details className="mt-1">
          <summary className="cursor-pointer text-muted-foreground">{t("Details")}</summary>
          <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all text-xs">{args}</pre>
        </details>
      )}
      {pending && (
        <>
          <ChangePreview tool={tool} />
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
  const t = useT();
  const reply = useAgent(s => s.selectionReply?.messageId === message.id ? s.selectionReply : null);
  const apply = (below: boolean) => {
    if (!reply) return;
    if (applySelection(reply.request, message.text, below)) useAgent.setState({ selectionReply: null });
    else useUi.getState().notify(t("Original selection unavailable. Select the text again."), { tone: "error" });
  };
  const user = message.role === "user";
  return (
    <div className={cn("flex", user ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "min-w-0 py-2",
          user ? "max-w-[92%] rounded-2xl rounded-br-md bg-brand-soft px-3" : "w-full px-1",
        )}
      >
        {!user && (
          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground">
            <Bot className="size-3.5" />
            Agent
          </div>
        )}
        {message.text ? (
          user
            ? <div className="whitespace-pre-wrap text-[13px] [overflow-wrap:anywhere]">{message.text}</div>
            : <MessageText text={message.text} sources={message.sources} />
        ) : message.streaming && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        {!!message.sources?.length && <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {t("Notes read")}
          {message.sources.map(id => <Citation key={id} id={id} />)}
        </div>}
        {reply && message.text && <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => apply(false)}>{t("Replace selection")}</Button>
          <Button size="sm" variant="outline" onClick={() => apply(true)}>{t("Insert below")}</Button>
          <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard.writeText(message.text)
            .then(() => useUi.getState().notify(t("Copied")))
            .catch(err => useUi.getState().notify(errorMessage(err), { tone: "error" }))}>{t("Copy text")}</Button>
        </div>}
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
  "Extract action items from the current note",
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
  const close = useUi((s) => s.setAgentOpen);
  const askConfirm = useUi((s) => s.askConfirm);
  const openSettings = useUi((s) => s.setSettingsOpen);
  const setSettings = useUi((s) => s.setSettingsSection);
  const selectedDocId = useWorkspace((s) =>
    s.selectedId && s.nodes[s.selectedId]?.kind === "doc" ? s.selectedId : null,
  );
  const noteName = useWorkspace(s => selectedDocId ? s.nodes[selectedDocId]?.name : null);
  const rootPath = useWorkspace((s) => s.rootPath);
  const [text, setText] = useState("");
  const selection = useAgent(s => s.selectionDraft?.root === rootPath ? s.selectionDraft : null);
  const [instruction, setInstruction] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setInstruction(selection?.instruction ?? "");
    if (selection) input.current?.focus();
  }, [selection]);
  const draft = selection ? instruction : text;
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
    const value = draft.trim();
    if (!value || !selectedValue || sending || runId) return;
    if (selection) {
      void send([value, t("Return only plain text. Do not use tools or edit notes."), selection.text].join("\n\n"), null, selection);
      return;
    }
    setText("");
    void send(value, selectedDocId).then((accepted) => {
      if (!accepted) setText((current) => current || value);
    });
  };

  const chooseModel = async (value: string) => {
    const separator = value.indexOf("::");
    if (separator < 1) return;
    try {
      const next = await api.agentSetDefaultModel(value.slice(0, separator), value.slice(separator + 2));
      useAgent.setState({ view: next });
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
      className="agent-enter relative z-30 flex h-full max-w-[35vw] shrink-0 flex-col bg-sidebar max-[1040px]:absolute max-[1040px]:right-0 max-[1040px]:z-40 max-[1040px]:max-w-[90vw] max-[1040px]:shadow-dialog"
      style={{ width }}
      aria-label={t("Agent")}
    >
      <AgentResizer width={width} />
      <div
        className="flex h-[var(--titlebar-height)] shrink-0 items-center gap-1.5 border-b border-border/70 px-3 pt-[var(--titlebar-inset)]"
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
          {!!modelOptions.length && !selectedValue && <option value="" disabled>{t("Choose a model")}</option>}
          {modelOptions.map(({ provider, model }) => (
            <option key={`${provider.id}::${model}`} value={`${provider.id}::${model}`}>
              {provider.name} · {provider.kind === "local_cli" ? t("Default") : model}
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
                  {t("Novion detects Codex CLI, Claude Code, API key environment variables and local model services.")}
                </p>
                <Button size="sm" variant="outline" className="mt-1" onClick={goConfigure}>
                  <Settings2 className="size-3.5" /> {t("Configure Agent")}
                </Button>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex min-h-full flex-col items-center justify-center gap-3 px-3 text-center">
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
                  {SUGGESTIONS.filter(item => selectedDocId || item === "Find related notes").map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      disabled={!selectedValue || sending || !!runId}
                      onClick={() => void send(t(suggestion), selectedDocId)}
                      className="rounded-xl border border-border/70 bg-background px-3 py-2.5 text-left text-xs text-foreground/80 transition-colors hover:bg-accent/60 hover:text-foreground"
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

          <div className="shrink-0 p-3">
            {!selection && <select aria-label={t("Workspace actions")} value=""
              className="mb-2 w-full rounded-md bg-muted px-2 py-1 text-xs"
              disabled={!!runId || sending}
              onChange={event => {
                const task = event.target.value;
                setText(current => task + " " + current);
                input.current?.focus();
              }}>
              <option value="" disabled>{t("Workspace actions")}</option>
              <option>{t("Search notes and cite sources for")}</option>
              <option>{t("Summarize and group notes about")}</option>
              <option>{t("Suggest links between notes about")}</option>
            </select>}
            {selection ? <div className="mb-2 flex items-start gap-2 rounded-lg bg-brand-soft p-2 text-xs">
              <span className="line-clamp-3 flex-1 break-all">{selection.text}</span>
              <button className="grid size-4 shrink-0 place-items-center" aria-label={t("Cancel")} onClick={() => useAgent.setState({ selectionDraft: null })}><X className="size-4" /></button>
            </div> : selectedDocId && (
              <div className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
                <span className="shrink-0">{t("Current note")}</span>
                <span className="truncate font-medium text-foreground">{noteName || t("Untitled")}</span>
              </div>
            )}
            <div className="rounded-2xl border border-border bg-background p-2.5 shadow-sm focus-within:border-brand/60 focus-within:ring-2 focus-within:ring-brand/10">
              <textarea
                ref={input}
                value={draft}
                onChange={(event) => (selection ? setInstruction : setText)(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeKey(event.nativeEvent)) return;
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
                  }
                }}
                rows={2}
                placeholder={selectedValue ? t("Ask Novion Agent…") : modelOptions.length ? t("Choose a model") : t("Configure a model first")}
                disabled={!selectedValue}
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
                    disabled={!draft.trim() || !selectedValue}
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

export function AgentButton() {
  const t = useT();
  const open = useUi((s) => s.setAgentOpen);
  return (
    <button
      type="button"
      data-no-window-drag
      onClick={() => open(true)}
      aria-label={t("Open Agent")}
      title={t("Open Agent")}
      className="absolute right-2 top-[var(--titlebar-center)] z-40 -translate-y-1/2 flex size-7 cursor-pointer items-center justify-center rounded-md text-brand transition-colors hover:bg-brand/10 active:bg-brand/15 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Bot aria-hidden="true" className="size-4.5" strokeWidth={1.9} />
    </button>
  );
}
