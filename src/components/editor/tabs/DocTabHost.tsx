import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/components/EmptyState";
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
  hasDocs,
}: {
  docId: string | null;
  hasDocs: boolean;
}) {
  const rootPath = useWorkspace((s) => s.rootPath);
  const nodes = useWorkspace((s) => s.nodes);
  const createDoc = useWorkspace((s) => s.createDoc);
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
    if (docId || visibleIds.length === 0) return;
    const fallback = visibleIds[visibleIds.length - 1];
    if (fallback) useWorkspace.getState().select(fallback);
  }, [docId, visibleIds]);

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
    push(docId);
    for (const id of recent) push(id);
    return live;
  }, [docId, recent, visibleIds]);

  const empty = !docId && visibleIds.length === 0;

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {visibleIds.length > 0 && !focusMode && <TabBar ids={visibleIds} activeId={docId} />}
      <div className="relative min-h-0 min-w-0 flex-1">
        {liveIds.map((id) => {
          const active = id === docId;
          return (
            <div
              key={`${id}:${rootPath}`}
              id={`doc-panel-${id}`}
              role="tabpanel"
              aria-labelledby={`tab-${id}`}
              aria-hidden={!active}
              className={cn(
                "absolute inset-0 flex min-w-0",
                active ? "z-10 visible" : "invisible pointer-events-none",
              )}
            >
              <DocView docId={id} active={active} />
            </div>
          );
        })}
        {empty && (
          <EmptyState
            hasDocs={hasDocs}
            onCreate={() => {
              void createDoc(null);
            }}
          />
        )}
      </div>
    </div>
  );
}
