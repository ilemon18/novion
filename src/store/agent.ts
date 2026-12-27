import type { SelectionRequest } from "@/lib/agent-selection";
import { create } from "zustand";
import {
  api,
  errorMessage,
  onAgentEvent,
  type AgentChatMessage,
  type AgentEventEnvelope,
  type AgentStateView,
  type AgentToolUpdate,
} from "@/lib/tauri";
import { useWorkspace } from "@/store/workspace";
import { saveQueue } from "@/lib/save-scheduler";
import { emitDocChanged } from "@/components/editor/doc-events";

export interface AgentUiMessage extends AgentChatMessage {
  streaming?: boolean;
  tools?: AgentToolUpdate[];
  error?: string;
}

interface AgentStore {
  selectionDraft: SelectionRequest | null;
  selectionRun: SelectionRequest | null;
  selectionReply: { request: SelectionRequest; messageId: string } | null;
  view: AgentStateView | null;
  messages: AgentUiMessage[];
  runId: string | null;
  lastRunId: string | null;
  sending: boolean;
  cancelPending: boolean;
  chatEpoch: number;
  loading: boolean;
  error: string | null;
  buffered: AgentEventEnvelope[];
  loadView: () => Promise<void>;
  loadChat: () => Promise<void>;
  send: (text: string, activeDocId: string | null, selection?: SelectionRequest) => Promise<boolean>;
  stop: () => Promise<void>;
  resolveTool: (callId: string, approve: boolean) => Promise<void>;
  clear: () => Promise<void>;
  receive: (envelope: AgentEventEnvelope) => void;
}

function toolAt(tools: AgentToolUpdate[] | undefined, update: AgentToolUpdate): AgentToolUpdate[] {
  const current = tools ?? [];
  const found = current.some((tool) => tool.callId === update.callId);
  return found
    ? current.map((tool) => (tool.callId === update.callId ? { ...tool, ...update } : tool))
    : [...current, update];
}

function streamingId(runId: string): string {
  return `stream_${runId}`;
}

function applyEvent(state: AgentStore, envelope: AgentEventEnvelope): Partial<AgentStore> | null {
  if (state.runId && envelope.runId !== state.runId) return null;
  if (!state.runId && envelope.runId === state.lastRunId) return null;
  const event = envelope.event;
  const assistantId = streamingId(envelope.runId);
  const withAssistant = (messages: AgentUiMessage[]): AgentUiMessage[] => {
    if (messages.some((message) => message.id === assistantId)) return messages;
    return [
      ...messages,
      { id: assistantId, role: "assistant", text: "", createdAt: Date.now(), streaming: true, tools: [] },
    ];
  };

  switch (event.type) {
    case "textDelta": {
      const messages = withAssistant(state.messages).map((message) =>
        message.id === assistantId ? { ...message, text: message.text + event.text } : message,
      );
      return { runId: envelope.runId, messages };
    }
    case "toolStarted":
    case "toolApprovalRequired":
    case "toolFinished": {
      const messages = withAssistant(state.messages).map((message) =>
        message.id === assistantId
          ? { ...message, tools: toolAt(message.tools, event.call) }
          : message,
      );
      return { runId: envelope.runId, messages };
    }
    case "runFinished": {
      const messages = withAssistant(state.messages).map((message) =>
        message.id === assistantId
          ? { ...message, ...event.message, streaming: false, tools: message.tools }
          : message,
      );
      return {
        runId: null,
        selectionReply: state.selectionRun ? { request: state.selectionRun, messageId: event.message.id } : state.selectionReply,
        selectionRun: null,
        lastRunId: envelope.runId,
        sending: false,
        cancelPending: false,
        messages,
        buffered: [],
      };
    }
    case "runFailed": {
      const messages = withAssistant(state.messages).map((message) =>
        message.id === assistantId
          ? {
              ...message,
              streaming: false,
              error: event.message,
              tools: message.tools?.map((tool) =>
                tool.status === "pending" || tool.status === "running"
                  ? { ...tool, status: "rejected" }
                  : tool,
              ),
            }
          : message,
      );
      return {
        runId: null,
        selectionRun: null,
        lastRunId: envelope.runId,
        sending: false,
        cancelPending: false,
        messages,
        error: event.message,
        buffered: [],
      };
    }
    case "workspaceChanged":
      void refreshWorkspace(event.docIds);
      return null;
  }
}

let workspaceRefreshQueue: Promise<void> = Promise.resolve();

function refreshWorkspace(docIds: string[]) {
  const expectedRoot = useWorkspace.getState().rootPath;
  workspaceRefreshQueue = workspaceRefreshQueue.then(async () => {
    try {
      const next = await api.ensure();
      if (useWorkspace.getState().rootPath !== expectedRoot) return;
      useWorkspace.getState().apply(next);
      for (const id of docIds) emitDocChanged(id);
    } catch (error) {
      useWorkspace.getState().setError(errorMessage(error));
    }
  });
}

let listenerInstalled = false;

export const useAgent = create<AgentStore>((set, get) => ({
  selectionDraft: null, selectionRun: null, selectionReply: null,
  view: null,
  messages: [],
  runId: null,
  lastRunId: null,
  sending: false,
  cancelPending: false,
  chatEpoch: 0,
  loading: false,
  error: null,
  buffered: [],

  loadView: async () => {
    try {
      set({ view: await api.agentGetState() });
    } catch (error) {
      set({ error: errorMessage(error) });
    }
  },

  loadChat: async () => {
    set((state) => ({ chatEpoch: state.chatEpoch + 1 }));
    const active = get().runId;
    if (active || get().sending) {
      set({
        runId: null,
        lastRunId: active ?? get().lastRunId,
        sending: false,
        cancelPending: false,
        buffered: [],
      });
      if (active) void api.agentStop(active).catch(() => undefined);
    }
    const epoch = get().chatEpoch;
    set({ loading: true, error: null, messages: [], selectionDraft: null, selectionRun: null, selectionReply: null });
    try {
      const chat = await api.agentGetChat();
      if (epoch !== get().chatEpoch) return;
      set({ messages: chat.messages, loading: false });
    } catch (error) {
      if (epoch !== get().chatEpoch) return;
      set({ messages: [], loading: false, error: errorMessage(error) });
    }
  },

  send: async (text, activeDocId, selection) => {
    const prompt = text.trim();
    if (!prompt || get().sending || get().runId) return false;
    const epoch = get().chatEpoch;
    set({ sending: true, cancelPending: false, error: null });
    try {
      await saveQueue.flushAll();
      if (get().chatEpoch !== epoch || (selection && selection.root !== useWorkspace.getState().rootPath)) {
        if (get().chatEpoch === epoch) set({ sending: false });
        return false;
      }
      const result = await api.agentSend(prompt, activeDocId);
      if (get().chatEpoch !== epoch) {
        void api.agentStop(result.runId).catch(() => undefined);
        return true;
      }
      const user: AgentUiMessage = { ...result.userMessage };
      set((state) => {
        const ids = new Set(state.messages.map((message) => message.id));
        return {
          selectionRun: selection ?? null,
          selectionDraft: state.selectionDraft === selection ? null : state.selectionDraft,
          runId: result.runId,
          messages: ids.has(user.id) ? state.messages : [...state.messages, user],
          buffered: state.buffered,
        };
      });
      if (get().cancelPending) {
        set({ cancelPending: false });
        void api.agentStop(result.runId).catch(() => undefined);
      }
      const buffered = get().buffered;
      if (buffered.length) {
        set({ buffered: [] });
        for (const envelope of buffered) get().receive(envelope);
      }
      return true;
    } catch (error) {
      set({ sending: false, cancelPending: false, error: errorMessage(error) });
      return false;
    }
  },

  stop: async () => {
    const runId = get().runId;
    if (!runId && get().sending) {
      set({ cancelPending: true });
    }
    try {
      await api.agentStop(runId);
    } catch (error) {
      set({ error: errorMessage(error) });
    }
  },

  resolveTool: async (callId, approve) => {
    const runId = get().runId;
    if (!runId) return;
    try {
      if (approve) await saveQueue.flushAll();
      await api.agentResolveTool(runId, callId, approve);
    } catch (error) {
      set({ error: errorMessage(error) });
    }
  },

  clear: async () => {
    if (get().runId) await get().stop();
    try {
      await api.agentClearChat();
      set({ messages: [], error: null, selectionRun: null, selectionReply: null, selectionDraft: null });
    } catch (error) {
      set({ error: errorMessage(error) });
    }
  },

  receive: (envelope) => {
    const state = get();
    if (state.sending && !state.runId) {
      set({ buffered: [...state.buffered, envelope] });
      return;
    }
    const patch = applyEvent(state, envelope);
    if (patch) set(patch);
  },
}));

export async function initAgentEvents(): Promise<() => void> {
  if (listenerInstalled) return () => undefined;
  listenerInstalled = true;
  try {
    return await onAgentEvent((envelope) => useAgent.getState().receive(envelope));
  } catch {
    listenerInstalled = false;
    return () => undefined;
  }
}

export async function refreshCurrentAgentChat() {
  await useAgent.getState().loadChat();
}
