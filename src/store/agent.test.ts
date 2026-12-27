import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  agentSend: vi.fn(),
  agentStop: vi.fn(async () => undefined),
  agentClearChat: vi.fn(async () => undefined),
  agentResolveTool: vi.fn(async () => undefined),
  agentGetState: vi.fn(),
  agentGetChat: vi.fn(),
  ensure: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  api,
  errorMessage: (error: unknown) => String(error),
  onAgentEvent: vi.fn(async () => () => undefined),
}));

vi.mock("@/store/workspace", () => ({
  useWorkspace: {
    getState: () => ({ rootPath: "/workspace", apply: vi.fn(), setError: vi.fn() }),
  },
}));

vi.mock("@/lib/save-scheduler", () => ({
  saveQueue: { flushAll: vi.fn(async () => undefined) },
}));

vi.mock("@/components/editor/doc-events", () => ({
  emitDocChanged: vi.fn(),
}));

import { useAgent } from "./agent";

function resetAgent() {
  useAgent.setState({
    selectionRun: null, selectionDraft: null, selectionReply: null,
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
  });
  api.agentSend.mockReset();
  api.agentStop.mockClear();
}

describe("Agent conversation state", () => {
  beforeEach(resetAgent);

  it("ignores late workspace chat responses", async () => {
    let finish!: (value: unknown) => void;
    api.agentGetChat.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ messages: [{ id: "new" }] });
    const old = useAgent.getState().loadChat();
    await useAgent.getState().loadChat();
    finish({ messages: [{ id: "old" }] });
    await old;
    expect(useAgent.getState().messages).toEqual([{ id: "new" }]);
  });

  it("turns pending tools into rejected cards when a run fails", () => {
    const store = useAgent.getState();
    store.receive({ runId: "run_1", event: { type: "textDelta", text: "Working" } });
    store.receive({
      runId: "run_1",
      event: {
        type: "toolApprovalRequired",
        call: { callId: "call_1", name: "update_note", arguments: {}, status: "pending" },
      },
    });

    store.receive({ runId: "run_1", event: { type: "runFailed", message: "cancelled" } });
    const message = useAgent.getState().messages[0];
    expect(message.tools?.[0].status).toBe("rejected");
    expect(useAgent.getState().runId).toBeNull();

    useAgent.getState().receive({ runId: "run_1", event: { type: "textDelta", text: "late" } });
    expect(useAgent.getState().messages[0].text).toBe("Working");
  });

  it("cancels a run that was still starting when Stop was pressed", async () => {
    let finishSend!: (value: unknown) => void;
    api.agentSend.mockReturnValue(
      new Promise((resolve) => {
        finishSend = resolve;
      }),
    );

    const pending = useAgent.getState().send("hello", null);
    await Promise.resolve();
    await useAgent.getState().stop();
    finishSend({
      runId: "run_starting",
      userMessage: { id: "u1", role: "user", text: "hello", createdAt: 1 },
    });
    await pending;

    expect(api.agentStop).toHaveBeenCalledWith(null);
    expect(api.agentStop).toHaveBeenCalledWith("run_starting");
  });
});

it("binds the selection to the completed reply without clearing a newer draft", async () => {
  resetAgent();
  const original = { root: "/workspace", id: "d_1", instruction: "Polish", text: "draft" };
  const newer = { ...original, text: "next" };
  useAgent.setState({ selectionDraft: original });
  api.agentSend.mockResolvedValueOnce({ runId: "edit", userMessage: { id: "user" } });
  const sending = useAgent.getState().send("Polish draft", null, original);
  useAgent.setState({ selectionDraft: newer });
  await sending;
  useAgent.getState().receive({ runId: "edit", event: { type: "runFinished",
    message: { id: "response", role: "assistant", text: "result", createdAt: 1 } } });
  expect(useAgent.getState().selectionDraft).toBe(newer);
  expect(useAgent.getState().selectionReply?.request).toBe(original);
  expect(useAgent.getState().selectionReply?.messageId).toBe("response");
});
