import { useEffect, type RefObject } from "react";
import type { Editor } from "@tiptap/react";
import { readPosition, savePosition } from "@/lib/reading-position";
import { useUi } from "@/store/ui";

export function useReadingPosition(
  scroller: RefObject<HTMLDivElement>, editor: Editor | null,
  active: boolean, root: string, id: string,
) {
  useEffect(() => {
    const el = scroller.current;
    if (!active || !editor || editor.isDestroyed || !el || !root) return;
    const position = readPosition(localStorage, root, id);
    const ui = useUi.getState();
    if (position && !ui.findSeed && !ui.findOpen && !editor.isFocused) {
      const end = editor.state.doc.content.size;
      editor.commands.setTextSelection(Math.min(position.cursor, end));
      el.scrollTop = position.top;
    }
    let top = el.scrollTop;
    let cursor = editor.state.selection.head;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const write = () => {
      clearTimeout(timer);
      savePosition(localStorage, root, id, { top, cursor });
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(write, 350);
    };
    const scroll = () => { top = el.scrollTop; schedule(); };
    const select = () => { cursor = editor.state.selection.head; schedule(); };
    el.addEventListener("scroll", scroll);
    editor.on("selectionUpdate", select);
    window.addEventListener("pagehide", write);
    return () => {
      el.removeEventListener("scroll", scroll);
      editor.off("selectionUpdate", select);
      window.removeEventListener("pagehide", write);
      write();
    };
  }, [scroller, editor, active, root, id]);
}
