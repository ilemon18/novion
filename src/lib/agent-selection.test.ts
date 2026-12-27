import { it, expect, vi } from "vitest";
import type { Editor } from "@tiptap/react";
import { applySelection, captureSelection } from "./agent-selection";
import { setActiveEditor, clearActiveEditor } from "./editor-registry";

const workspace = vi.hoisted(() => ({ rootPath: "a", selectedId: "note" }));
vi.mock("@/store/workspace", () => ({ useWorkspace: { getState: () => workspace } }));

it("never replaces a changed document or a different note", () => {
  const doc = { textBetween: () => "original", resolve: () => ({ depth: 1, after: () => 12 }) };
  const insert = vi.fn(() => ({ run: () => true }));
  const state = { doc, selection: { from: 1, to: 9 } };
  const editor = { state, isEditable: true, chain: () => ({ focus: () => ({ insertContentAt: insert }) }) } as unknown as Editor;
  setActiveEditor(editor);
  try {
    const request = captureSelection(editor, "rewrite")!;
    workspace.selectedId = "other";
    expect(applySelection(request, "answer", false)).toBe(false);
    workspace.selectedId = "note";
    state.doc = { ...doc };
    expect(applySelection(request, "answer", false)).toBe(false);
    expect(insert).not.toHaveBeenCalled();
    state.doc = doc;
    expect(applySelection(request, "<b>plain</b>", false)).toBe(true);
    expect(insert).toHaveBeenCalledWith({ from: 1, to: 9 }, { type: "text", text: "<b>plain</b>" });
    expect(applySelection(request, "extra", true)).toBe(true);
    expect(insert).toHaveBeenLastCalledWith(12, [{ type: "paragraph", content: [{ type: "text", text: "extra" }] }]);
  } finally {
    clearActiveEditor();
  }
});
