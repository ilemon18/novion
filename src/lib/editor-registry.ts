import type { Editor } from "@tiptap/react";

/**
 * The editor instance of the focused document.
 *
 * A tab host can keep a few DocView instances mounted; only the visible one
 * owns this slot. `clearActiveEditor` is guarded so a hidden tab tearing down
 * cannot erase the editor of the tab that is currently on screen.
 */
let active: Editor | null = null;

export function setActiveEditor(editor: Editor | null): void {
  active = editor;
}

/** Clears the slot only when `editor` is the one currently registered. */
export function clearActiveEditor(editor?: Editor | null): void {
  if (!editor || active === editor) active = null;
}

export function getActiveEditor(): Editor | null {
  return active;
}
