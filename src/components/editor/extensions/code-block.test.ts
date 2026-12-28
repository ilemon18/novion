import { getExtensionField, inputRulesPlugin, type Editor } from "@tiptap/react";
import { Schema } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { expect, it, vi } from "vitest";
import { CodeBlockView } from "./code-block";

vi.mock("@/i18n", () => ({ t: (key: string) => key }));

const schema = new Schema({ nodes: {
  doc: { content: "block+" },
  paragraph: { group: "block", content: "text*" },
  codeBlock: { group: "block", content: "text*", code: true, attrs: { language: { default: null } } },
  text: {},
} });

function typeText(text: string) {
  let state = EditorState.create({ schema });
  const view = {
    get state() { return state; },
    dispatch(tr: Transaction) { state = state.apply(tr); },
  };
  const editor = { view, extensionManager: { commands: {} } } as unknown as Editor;
  const rules = getExtensionField(CodeBlockView, "addInputRules", { type: schema.nodes.codeBlock })();
  const plugin = inputRulesPlugin({ editor, rules });
  for (const char of text) {
    const { from, to } = state.selection;
    if (!plugin.props.handleTextInput!.call(plugin, editor.view, from, to, char, () => state.tr.insertText(char))) {
      view.dispatch(state.tr.insertText(char));
    }
  }
  return state.selection.$from.parent;
}

it("enters a code block on the third backtick and keeps typing inside it", () => {
  expect(typeText("``").type.name).toBe("paragraph");
  const block = typeText("```");
  expect(block.type.name).toBe("codeBlock");
  expect(block.textContent).toBe("");
  expect(typeText("```const x = 1").textContent).toBe("const x = 1");
});

it("leaves inline and already fenced backticks alone and preserves tilde rules", () => {
  expect(typeText("text ```").textContent).toBe("text ```");
  expect(typeText("``````").textContent).toBe("```");
  expect(typeText("~~~js ").attrs.language).toBe("js");
});
