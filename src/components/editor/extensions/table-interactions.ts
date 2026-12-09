import { Extension, type Editor } from "@tiptap/react";
import {
  deleteEmptyParagraphBesideTable,
  deleteRowOrTable,
  deleteSelectedEmptyRows,
  type Dispatch,
} from "../table-commands";

function run(editor: Editor, command: (state: Editor["state"], dispatch?: Dispatch) => boolean) {
  return command(editor.state, (tr) => {
    editor.view.dispatch(tr);
  });
}

/**
 * Conservative keys for table rows.
 *
 * Plain Backspace/Delete are only intercepted for an empty whole-row selection
 * or an empty paragraph hugging a table; every other caret movement keeps the
 * native ProseMirror behaviour. The extension runs before `tableEditing` so a
 * row selection is handled here instead of deleting the cell contents.
 */
export const TableInteractions = Extension.create({
  name: "tableInteractions",
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      "Mod-Shift-Backspace": () => run(this.editor, deleteRowOrTable),
      "Mod-Shift-Delete": () => run(this.editor, deleteRowOrTable),
      Backspace: () =>
        run(this.editor, deleteSelectedEmptyRows) ||
        run(this.editor, deleteEmptyParagraphBesideTable),
      Delete: () =>
        run(this.editor, deleteSelectedEmptyRows) ||
        run(this.editor, deleteEmptyParagraphBesideTable),
    };
  },
});
