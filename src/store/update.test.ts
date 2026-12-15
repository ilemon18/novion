import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The update button is one control driving one state machine, so the state
 * machine is what has to be tested: click → download → progress → restart →
 * install, plus the paths that must not look like "nothing happened".
 *
 * The Tauri bridge, the save queue, the notice store and the translator are all
 * mocked: this file checks the transitions, not the platform.
 */
type AutoListener = (
  state: { autoUpdate: boolean },
  previous: { autoUpdate: boolean },
) => void;

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  updateCheck: vi.fn(),
  updateDownload: vi.fn(),
  updateInstall: vi.fn(),
  updateStartupReport: vi.fn(),
  isDebugBuild: vi.fn(),
  subscribe: vi.fn(),
  flushAll: vi.fn(),
  autoUpdate: false,
  listener: null as null | AutoListener,
}));

vi.mock("@/lib/tauri", () => ({
  api: {
    updateCheck: mocks.updateCheck,
    updateDownload: mocks.updateDownload,
    updateInstall: mocks.updateInstall,
    updateStartupReport: mocks.updateStartupReport,
    isDebugBuild: mocks.isDebugBuild,
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  onUpdateProgress: async () => () => undefined,
}));

vi.mock("@/lib/save-scheduler", () => ({ saveQueue: { flushAll: mocks.flushAll } }));

vi.mock("@/store/ui", () => ({
  useUi: {
    getState: () => ({ notify: mocks.notify, autoUpdate: mocks.autoUpdate }),
    subscribe: mocks.subscribe,
  },
}));

// the catalogue is keyed by English text, so a mocked `t` returns the key
vi.mock("@/i18n", () => ({ t: (key: string) => key }));

import { useUpdate } from "./update";

const release = {
  available: true,
  hasRelease: true,
  current: "0.0.1",
  latest: "0.0.2",
  name: "v0.0.2",
  notes: "",
  pageUrl: "",
  publishedAt: "",
  assetName: "novion-macos-0.0.2.dmg",
  assetSize: 12_000_000,
  downloadUrl: "https://github.com/ilemon18/novion/releases/download/v0.0.2/x.dmg",
  checksum: "abc",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.autoUpdate = false;
  mocks.listener = null;
  mocks.isDebugBuild.mockResolvedValue(false);
  mocks.subscribe.mockImplementation((listener: AutoListener) => {
    mocks.listener = listener;
    return () => undefined;
  });
  mocks.updateDownload.mockResolvedValue("/cache/updates/x.dmg");
  mocks.updateStartupReport.mockResolvedValue(null);
  mocks.flushAll.mockResolvedValue(undefined);
  useUpdate.setState({
    status: "idle",
    manual: false,
    debugBuild: null,
    info: null,
    percent: 0,
    error: null,
    installedTo: "",
  });
});

/**
 * `startUpdateWatcher` runs once per module (`started`), so watcher tests need a
 * fresh module instance; the mocked platform below stays shared.
 */
async function freshUpdate() {
  vi.resetModules();
  return await import("./update");
}

afterEach(() => {
  // clears the "the app did not restart" timer
  useUpdate.getState().dismiss();
});

describe("the update flow behind the single button", () => {
  it("goes check → available → downloading → ready → installing", async () => {
    mocks.updateCheck.mockResolvedValue(release);
    mocks.updateInstall.mockResolvedValue({
      mode: "restart",
      path: "/cache/updates/x.dmg",
      installedTo: "/Applications/Novion.app",
      previous: "",
    });

    await useUpdate.getState().check(true);
    expect(useUpdate.getState().status).toBe("available");

    await useUpdate.getState().download();
    expect(mocks.updateDownload).toHaveBeenCalledWith(release.downloadUrl, release.assetName, "abc");
    expect(useUpdate.getState().status).toBe("ready");
    expect(useUpdate.getState().percent).toBe(100);

    await useUpdate.getState().install();
    // the version the helper must verify travels with the click
    expect(mocks.updateInstall).toHaveBeenCalledWith("0.0.2");
    expect(useUpdate.getState().installedTo).toBe("/Applications/Novion.app");
  });

  it("cannot install before the file is complete", async () => {
    await useUpdate.getState().install();
    expect(mocks.updateInstall).not.toHaveBeenCalled();
  });

  it("reports a failed download as a retryable error", async () => {
    mocks.updateCheck.mockResolvedValue(release);
    mocks.updateDownload.mockRejectedValue(
      Object.assign(new Error("断网了"), { code: "update_network" }),
    );

    await useUpdate.getState().check(true);
    await useUpdate.getState().download();

    expect(useUpdate.getState().status).toBe("error");
    expect(useUpdate.getState().error).toBe("断网了");
    expect(mocks.notify).toHaveBeenCalled();
  });

  it("keeps a ready download when a silent check runs", async () => {
    mocks.updateCheck.mockResolvedValue(release);
    await useUpdate.getState().check(true);
    await useUpdate.getState().download();

    await useUpdate.getState().check(false);
    expect(useUpdate.getState().status).toBe("ready");
    expect(mocks.updateCheck).toHaveBeenCalledTimes(1);
  });

  it("says so when the repository has no release at all", async () => {
    mocks.updateCheck.mockResolvedValue({ ...release, available: false, hasRelease: false });

    await useUpdate.getState().check(true);
    expect(useUpdate.getState().status).toBe("uptodate");
    expect(mocks.notify).toHaveBeenCalledWith("No published release yet");
  });

  it("ignores silent checks in a debug build but still honours a manual one", async () => {
    mocks.isDebugBuild.mockResolvedValue(true);
    const { useUpdate: fresh } = await freshUpdate();
    fresh.setState({ debugBuild: true });
    mocks.updateCheck.mockResolvedValue(release);

    await fresh.getState().check(true);
    expect(mocks.updateCheck).toHaveBeenCalledWith(true);

    // the manual path is the only one a debug build takes
    mocks.updateCheck.mockClear();
    await fresh.getState().check(false);
    expect(mocks.updateCheck).not.toHaveBeenCalled();
  });

  it("falls back to the file manager when the bundle cannot be replaced", async () => {
    mocks.updateCheck.mockResolvedValue(release);
    mocks.updateInstall.mockResolvedValue({
      mode: "manual",
      path: "/cache/updates/x.dmg",
      installedTo: "",
      previous: "",
    });

    await useUpdate.getState().check(true);
    await useUpdate.getState().download();
    await useUpdate.getState().install();

    // "manual" means the app keeps running on the old build, so the button must
    // stay usable instead of sitting on "installing" forever
    expect(useUpdate.getState().status).toBe("available");
  });
});

describe("automatic updates behind the settings switch", () => {
  it("checks and downloads at launch, then waits for the explicit install", async () => {
    mocks.autoUpdate = true;
    mocks.updateCheck.mockResolvedValue(release);
    const { useUpdate: fresh, startUpdateWatcher } = await freshUpdate();

    startUpdateWatcher();
    await vi.waitFor(() => expect(fresh.getState().status).toBe("ready"));

    expect(mocks.updateDownload).toHaveBeenCalledWith(
      release.downloadUrl,
      release.assetName,
      "abc",
    );
    expect(fresh.getState().percent).toBe(100);
    // automatic updates never restart the app on their own
    expect(mocks.updateInstall).not.toHaveBeenCalled();
  });

  it("leaves the launch silent when the switch is off, but still reports the last install", async () => {
    const { startUpdateWatcher } = await freshUpdate();

    startUpdateWatcher();
    await vi.waitFor(() => expect(mocks.updateStartupReport).toHaveBeenCalled());

    expect(mocks.updateCheck).not.toHaveBeenCalled();
    expect(mocks.updateDownload).not.toHaveBeenCalled();
  });

  it("does no launch-time work at all in a debug build", async () => {
    mocks.autoUpdate = true;
    mocks.isDebugBuild.mockResolvedValue(true);
    const { useUpdate: fresh, startUpdateWatcher } = await freshUpdate();

    startUpdateWatcher();
    await vi.waitFor(() => expect(fresh.getState().debugBuild).toBe(true));

    expect(mocks.updateStartupReport).not.toHaveBeenCalled();
    expect(mocks.updateCheck).not.toHaveBeenCalled();
  });

  it("runs the automatic flow as soon as the switch is turned on", async () => {
    mocks.updateCheck.mockResolvedValue(release);
    const { startUpdateWatcher } = await freshUpdate();

    startUpdateWatcher();
    await vi.waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
    expect(mocks.updateCheck).not.toHaveBeenCalled();

    mocks.autoUpdate = true;
    mocks.listener?.({ autoUpdate: true }, { autoUpdate: false });
    await vi.waitFor(() => expect(mocks.updateDownload).toHaveBeenCalled());
  });

  it("keeps a failed install report instead of burying it in a check", async () => {
    mocks.autoUpdate = true;
    mocks.updateStartupReport.mockResolvedValue({
      attempted: "0.0.2",
      current: "0.0.1",
      ok: false,
      installedTo: "",
      previous: "",
    });
    const { useUpdate: fresh, startUpdateWatcher } = await freshUpdate();

    startUpdateWatcher();
    await vi.waitFor(() => expect(fresh.getState().status).toBe("error"));

    expect(mocks.updateCheck).not.toHaveBeenCalled();
  });
});
