import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/components/EmptyState";
import { currentSplit, splitTabs, type SplitPair } from "@/lib/tabs-state";
import { useTabs } from "@/store/tabs";
import { useUi } from "@/store/ui";
import { useWorkspace } from "@/store/workspace";
import { cn } from "@/lib/utils";
import DocView from "@/components/editor/DocView";
import { TabBar } from "./TabBar";

/**
 * How many document editors stay mounted. The active tab plus the two most
 * recently used tabs keep their scroll position and undo stack; everything
 * else is metadata only. Increase deliberately: each TipTap instance holds a
 * ProseMirror document and up to 50 history steps.
 */
const MAX_LIVE_EDITORS = 3;

export default function DocTabHost({
  docId,
}: {
  docId: string | null;
}) {
  const rootPath = useWorkspace((s) => s.rootPath);
  const nodes = useWorkspace((s) => s.nodes);
  const selected = useWorkspace(s => s.selectedId);
  const ids = useTabs((s) => s.ids);
  const focusMode = useUi((s) => s.focusMode);

  // Load the list for the current workspace, dropping ids that no longer name
  // a document before the first paint. The store itself never imports
  // workspace state.
  useEffect(() => {
    if (!rootPath) return;
    useTabs.getState().load(rootPath);
    const valid = new Set<string>();
    for (const node of Object.values(useWorkspace.getState().nodes)) {
      if (node.kind === "doc") valid.add(node.id);
    }
    useTabs.getState().prune(valid);
  }, [rootPath]);

  // Make sure the restored active document is represented as a tab.
  useEffect(() => {
    if (docId) useTabs.getState().open(docId);
  }, [docId]);

  const visibleIds = useMemo(
    () => ids.filter((id) => nodes[id]?.kind === "doc"),
    [ids, nodes],
  );

  // If the active document disappeared (purged / external deletion), land on
  // the last surviving tab instead of a blank page. An intentionally empty tab
  // list stays empty.
  useEffect(() => {
    if (selected || docId || visibleIds.length === 0) return;
    const fallback = visibleIds[visibleIds.length - 1];
    if (fallback) useWorkspace.getState().select(fallback);
  }, [docId, selected, visibleIds]);

  const [pair, setPair] = useState<SplitPair | null>(null);
  const validPair = currentSplit(pair, docId, visibleIds);
  const split = focusMode ? null : validPair;
  useEffect(() => { setPair(null); }, [rootPath]);
  useEffect(() => {
    if (pair && !validPair) setPair(null);
  }, [pair, validPair]);
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    if (!docId) return;
    setRecent((current) =>
      [docId, ...current.filter((id) => id !== docId)].slice(0, MAX_LIVE_EDITORS),
    );
  }, [docId]);

  const liveIds = useMemo(() => {
    const live: string[] = [];
    const push = (id: string | null) => {
      if (!id || live.includes(id) || live.length >= MAX_LIVE_EDITORS) return;
      if (id !== docId && !visibleIds.includes(id)) return;
      live.push(id);
    };
    // Keep DOM order stable when focus crosses the divider.
    split?.forEach(push);
    push(docId);
    for (const id of recent) push(id);
    return live;
  }, [docId, recent, visibleIds, split]);

  const empty = !docId;
  const showTabs = visibleIds.length > 0 && !focusMode;

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {showTabs && (
        <TabBar
          ids={visibleIds}
          activeId={docId}
          split={!!split}
          toggleSplit={() => setPair(split ? null : splitTabs(docId, visibleIds, recent))}
        />
      )}
      <div className={cn("relative flex min-h-0 min-w-0 flex-1", !focusMode && "workspace-page", showTabs && "[--agent-space:0px]")}>
        {liveIds.map((id) => {
          const active = id === docId;
          const shown = active || !!split?.includes(id);
          const activate = () => { if (shown && !active) useWorkspace.getState().select(id); };
          return (
            <div
              key={`${id}:${rootPath}`}
              id={`doc-panel-${id}`}
              role="tabpanel"
              aria-labelledby={`tab-${id}`}
              aria-hidden={!shown}
              onPointerDownCapture={activate}
              onFocusCapture={activate}
              className={cn(
                "absolute inset-y-0 flex min-w-0",
                !split ? "inset-x-0" : id === split[0] ? "left-0 w-1/2 border-r" : "right-0 w-1/2",
                split && "border-t-2",
                split && (active ? "border-t-brand" : "border-t-transparent"),
                shown ? "z-10 visible" : "invisible pointer-events-none",
              )}
            >
              <DocView docId={id} active={active} visible={shown} />
            </div>
          );
        })}
        {empty && <EmptyState />}
      </div>
    </div>
  );
}
