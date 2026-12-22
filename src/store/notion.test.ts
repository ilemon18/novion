import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  notionGetState: vi.fn(),
  notionConnect: vi.fn(),
  notionDisconnect: vi.fn(),
  notionSetParent: vi.fn(),
  notionSetAutoSync: vi.fn(),
  notionSync: vi.fn(),
  flushAll: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  api: {
    notionGetState: mocks.notionGetState,
    notionConnect: mocks.notionConnect,
    notionDisconnect: mocks.notionDisconnect,
    notionSetParent: mocks.notionSetParent,
    notionSetAutoSync: mocks.notionSetAutoSync,
    notionSync: mocks.notionSync,
  },
  onNotionProgress: vi.fn(async () => () => undefined),
  errorCode: (err: unknown) =>
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code: unknown }).code)
      : null,
  errorMessage: (err: unknown) =>
    typeof err === "object" && err !== null && "message" in err
      ? String((err as { message: unknown }).message)
      : String(err),
}));

vi.mock("@/lib/save-scheduler", () => ({
  saveQueue: { flushAll: mocks.flushAll },
}));

import { useNotion } from "./notion";

const state = {
  connected: true,
  tokenTail: "oken",
  workspaceName: "Workspace",
  botName: "Novion",
  parentPageId: "root-page",
  parentPageTitle: "Root",
  parentUrl: "https://www.notion.so/root-page",
  syncedDocs: 0,
  syncedFolders: 0,
  lastSyncAt: 100,
  autoSync: false,
  autoSyncIntervalDays: 1 as const,
};

const stats = {
  foldersCreated: 0,
  pagesCreated: 0,
  pagesUpdated: 0,
  pagesVerified: 0,
  pagesRestored: 0,
  pagesTrashed: 0,
  foldersRestored: 0,
  foldersTrashed: 0,
  imagesUploaded: 0,
  imagesFailed: 0,
  failures: [],
  lastSyncAt: 200,
  parentUrl: state.parentUrl,
  rootRestored: false,
  rootRecreated: false,
  rootTitle: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flushAll.mockResolvedValue(undefined);
  mocks.notionGetState.mockResolvedValue(state);
  mocks.notionSetAutoSync.mockResolvedValue({
    ...state,
    autoSync: true,
    autoSyncIntervalDays: 7,
  });
  useNotion.setState({
    info: state,
    loading: false,
    connecting: false,
    settingParent: false,
    savingAutoSync: false,
    syncing: false,
    progress: null,
    error: null,
    lastErrorCode: null,
    lastStats: null,
  });
});

describe("Notion store", () => {
  it("saves the automatic-sync preference returned by the backend", async () => {
    const ok = await useNotion.getState().setAutoSync(true, 7);

    expect(ok).toBe(true);
    expect(mocks.notionSetAutoSync).toHaveBeenCalledWith(true, 7);
    expect(useNotion.getState().info?.autoSync).toBe(true);
    expect(useNotion.getState().info?.autoSyncIntervalDays).toBe(7);
    expect(useNotion.getState().savingAutoSync).toBe(false);
  });

  it("keeps the previous preference when saving fails", async () => {
    mocks.notionSetAutoSync.mockRejectedValue({
      code: "notion_no_parent",
      message: "missing target",
    });

    const ok = await useNotion.getState().setAutoSync(true, 30);

    expect(ok).toBe(false);
    expect(useNotion.getState().info).toBe(state);
    expect(useNotion.getState().lastErrorCode).toBe("notion_no_parent");
  });

  it("shares one in-flight run between manual and automatic callers", async () => {
    let finish: (value: typeof stats) => void = () => undefined;
    const pending = new Promise<typeof stats>((resolve) => {
      finish = resolve;
    });
    mocks.notionSync.mockReturnValue(pending);

    const manual = useNotion.getState().sync();
    const automatic = useNotion.getState().sync(false, "auto");
    await Promise.resolve();

    expect(mocks.flushAll).toHaveBeenCalledTimes(1);
    expect(mocks.notionSync).toHaveBeenCalledTimes(1);
    expect(useNotion.getState().syncing).toBe(true);

    finish(stats);
    await Promise.all([manual, automatic]);

    expect(useNotion.getState().syncing).toBe(false);
    expect(useNotion.getState().lastStats).toEqual(stats);
  });

  it("treats a busy automatic run as a quiet retry instead of an error", async () => {
    mocks.notionSync.mockRejectedValue({
      code: "notion_sync_busy",
      message: "busy",
    });

    const result = await useNotion.getState().sync(false, "auto");

    expect(result).toBeNull();
    expect(useNotion.getState().error).toBeNull();
    expect(useNotion.getState().lastErrorCode).toBe("notion_sync_busy");
    expect(useNotion.getState().syncing).toBe(false);
  });
});
