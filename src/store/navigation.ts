import { create } from "zustand";
import { closedAfter, emptyTrail, travel, visit, type Direction, type Trail } from "@/lib/navigation";
import { isTrashed, useWorkspace } from "./workspace";
import { useTabs } from "./tabs";
import { useUi } from "./ui";

export const useNavigation = create<Trail>(() => emptyTrail);
let navigating = false;

function valid(id: string) {
  const { nodes } = useWorkspace.getState();
  return nodes[id]?.kind === "doc" && !isTrashed(nodes, id);
}

useWorkspace.subscribe((state, prev) => {
  if (state.rootPath !== prev.rootPath) {
    useNavigation.setState(emptyTrail);
    return;
  }
  if (state.selectedId === prev.selectedId || navigating) return;
  const from = prev.selectedId && prev.nodes[prev.selectedId]?.kind === "doc" ? prev.selectedId : null;
  if (from || state.selectedId) useNavigation.setState(visit(useNavigation.getState(), from));
});

useTabs.subscribe((state, prev) => {
  if (state.rootPath !== prev.rootPath || state.ids === prev.ids) return;
  useNavigation.setState(s => ({ closed: closedAfter(s.closed, prev.ids, state.ids).filter(valid) }));
});

function destination(direction: Direction, target?: string) {
  const { selectedId, nodes } = useWorkspace.getState();
  return travel(useNavigation.getState(), direction,
    selectedId && nodes[selectedId]?.kind === "doc" ? selectedId : null, id => valid(id) && (!target || id === target));
}

export function canGo(direction: Direction) {
  return !!destination(direction);
}

function show(id: string) {
  const ui = useUi.getState();
  ui.setFindSeed(null);
  ui.setFindOpen(false);
  useWorkspace.getState().reveal(id);
}

export function go(direction: Direction, target?: string) {
  const next = destination(direction, target);
  if (!next) return;
  navigating = true;
  try {
    useNavigation.setState(next.trail);
    show(next.target);
  } finally {
    navigating = false;
  }
}

export function canReopen() {
  return useUi.getState().features.tabs && useNavigation.getState().closed.some(valid);
}

export function reopen() {
  const id = useNavigation.getState().closed.find(valid);
  if (id && canReopen()) show(id);
}
