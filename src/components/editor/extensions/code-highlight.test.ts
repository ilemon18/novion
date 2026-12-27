import { expect, it } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { highlightPlugin } from "./code-highlight";

const schema = new Schema({ nodes: {
  doc: { content: "block+" },
  paragraph: { group: "block", content: "text*" },
  codeBlock: { group: "block", content: "text*", attrs: { language: { default: "javascript" } } },
  text: {},
} });

it("keeps incremental highlights identical to a fresh render across edits", () => {
  const code = schema.node("codeBlock", null, schema.text("const x = 42"));
  const paragraph = schema.node("paragraph", null, schema.text("notes"));
  const plugins = [highlightPlugin];
  const doc = schema.node("doc", null, [code, paragraph, code]);
  let state = EditorState.create({ doc, plugins });
  const marks = (s: EditorState) => highlightPlugin.getState(s)!.find();
  expect(marks(state).length).toBeGreaterThan(0);
  const verify = () => expect(marks(state)).toEqual(marks(EditorState.create({ doc: state.doc, plugins })));
  state = state.apply(state.tr.insertText("abc", code.nodeSize + 2));
  verify();
  state = state.apply(state.tr.insertText("123", 11, 13));
  verify();
  state = state.apply(state.tr.delete(0, state.doc.child(0).nodeSize));
  verify();
  state = state.apply(state.tr.insert(0, code).insert(0, paragraph));
  verify();
});
