import { describe, expect, it } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { blockIndexAt, blockStart, selectionQuote } from "./comment-anchor";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block" },
    text: { group: "inline" },
  },
});

function docWith(paragraphs: string[]) {
  return schema.node(
    "doc",
    null,
    paragraphs.map((text) =>
      schema.node("paragraph", null, text ? [schema.text(text)] : []),
    ),
  );
}

describe("comment anchors", () => {
  it("maps a document position to its top-level block", () => {
    const doc = docWith(["one", "two"]);
    // paragraph "one" occupies [0, 5): open(1) + text(3) + close(1)
    expect(blockIndexAt(doc, 1)).toBe(0);
    expect(blockIndexAt(doc, 5)).toBe(1);
    expect(blockStart(doc, 1)).toBe(5);
  });

  it("returns the last block for a position at the very end", () => {
    const doc = docWith(["one", "two"]);
    expect(blockIndexAt(doc, doc.content.size)).toBe(1);
  });

  it("collapses whitespace in the excerpt", () => {
    const doc = docWith(["hello   world"]);
    expect(selectionQuote(doc, 1, 5)).toBe("hell");
  });
});
