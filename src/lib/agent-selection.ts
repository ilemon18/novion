import type { Editor } from "@tiptap/react";
import { getActiveEditor } from "./editor-registry";
import { useWorkspace } from "@/store/workspace";

export interface SelectionRequest {
  id: string;
  root: string;
  text: string;
  instruction: string;
}

// Only the original, immutable ProseMirror document may receive the reply.
const targets = new WeakMap<SelectionRequest, { doc: Editor["state"]["doc"]; from: number; to: number }>();

export function captureSelection(editor: Editor, instruction: string) {
  const { selectedId: id, rootPath: root } = useWorkspace.getState();
  const { doc, selection: { from, to } } = editor.state;
  const text = doc.textBetween(from, to, "\n");
  if (!id || !text.trim()) return;
  const request = { id, root, text, instruction };
  targets.set(request, { doc, from, to });
  return request;
}

export function applySelection(request: SelectionRequest, answer: string, below: boolean) {
  const target = targets.get(request);
  const editor = getActiveEditor();
  const { selectedId, rootPath } = useWorkspace.getState();
  if (!editor?.isEditable || editor.isDestroyed || !target || editor.state.doc !== target.doc ||
      selectedId !== request.id || rootPath !== request.root || !answer.trim()) return false;
  const { doc, from, to } = target;
  const lines = answer.split(/\r?\n/);
  const blocks = lines.map(text => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] }));
  const end = doc.resolve(to);
  if (below && !end.depth) return false;
  const range = below ? end.after(1) : { from, to };
  const content = below || lines.length > 1 ? blocks : { type: "text", text: answer };
  return editor.chain().focus().insertContentAt(range, content).run();
}
