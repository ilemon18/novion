import { Extension } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { highlight, type Token } from "@/lib/highlight/tokenize";

/**
 * Syntax highlighting for code blocks.
 *
 * Pure decoration layer: the document (and therefore the JSON on disk) keeps
 * exactly one plain text node per code block, so highlighting can be removed or
 * changed without touching stored data.
 *
 * `language` comes from the node's own attribute (set by the Rust/JSON format
 * already); when it is missing the block is auto-detected once.
 */

/** Blocks above this size stay plain: highlighting must never make typing lag. */
const MAX_HIGHLIGHT_CHARS = 20_000;
/**
 * Small LRU of token lists, keyed by language + text.
 *
 * Bounded by *tokens* as well as by entries: a single 20 000-character code
 * block can produce thousands of tokens, so 48 entries alone could pin tens of
 * megabytes of decoration data for code the user has scrolled past.
 */
const CACHE_LIMIT = 48;
const CACHE_TOKEN_BUDGET = 40_000;
const tokenCache = new Map<string, Token[]>();
let cachedTokens = 0;

function forget(key: string) {
  const tokens = tokenCache.get(key);
  if (!tokens) return;
  cachedTokens -= tokens.length;
  tokenCache.delete(key);
}

function tokensFor(language: string | null, text: string): Token[] {
  const key = `${language ?? ""}\u0000${text}`;
  const cached = tokenCache.get(key);
  if (cached) {
    // refresh recency
    tokenCache.delete(key);
    tokenCache.set(key, cached);
    return cached;
  }
  const tokens = highlight(text, language);
  if (tokenCache.size >= CACHE_LIMIT) {
    const oldest = tokenCache.keys().next();
    if (!oldest.done) forget(oldest.value);
  }
  while (cachedTokens + tokens.length > CACHE_TOKEN_BUDGET && tokenCache.size > 0) {
    const oldest = tokenCache.keys().next();
    if (oldest.done) break;
    forget(oldest.value);
  }
  tokenCache.set(key, tokens);
  cachedTokens += tokens.length;
  return tokens;
}

function tokensIn(doc: ProseMirrorNode, from = 0, to = doc.content.size): Decoration[] {
  const decorations: Decoration[] = [];

  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const text = node.textContent;
    if (!text || text.length > MAX_HIGHLIGHT_CHARS) return false;

    const language = (node.attrs.language as string | null | undefined) ?? null;
    for (const token of tokensFor(language, text)) {
      // +1 skips the code block's opening token
      decorations.push(
        Decoration.inline(pos + 1 + token.from, pos + 1 + token.to, {
          class: `tok-${token.type}`,
        }),
      );
    }
    return false;
  });

  return decorations;
}

// Include entire enclosing blocks so old tokens at either edge are discarded.
function bounds(doc: ProseMirrorNode, start: number, end: number) {
  const a = doc.resolve(start);
  const b = doc.resolve(end);
  return [a.depth ? a.before(1) : start, b.depth ? b.after(1) : end] as const;
}

export const highlightPlugin = new Plugin<DecorationSet>({
  key: new PluginKey("codeHighlight"),
  state: {
    init: (_, state) => DecorationSet.create(state.doc, tokensIn(state.doc)),
    apply(tr, previous) {
      if (!tr.docChanged) return previous;
      // Multi-step transforms and attribute-only changes can have empty
      // or disjoint maps. Rebuild in those uncommon cases.
      const ranges: number[][] = [];
      if (tr.steps.length === 1) tr.mapping.maps[0].forEach((...range) => ranges.push(range));
      if (ranges.length !== 1) return DecorationSet.create(tr.doc, tokensIn(tr.doc));
      const [a, b, c, d] = ranges[0];
      const [from, to] = bounds(tr.before, a, b);
      const [nextFrom, nextTo] = bounds(tr.doc, c, d);
      const mapped = previous.remove(previous.find(from, to)).map(tr.mapping, tr.doc);
      return mapped.add(tr.doc, tokensIn(tr.doc, nextFrom, nextTo));
    },
  },
  props: { decorations(state) { return this.getState(state); } },
});

export const CodeHighlight = Extension.create({
  name: "codeHighlight",
  addProseMirrorPlugins: () => [highlightPlugin],
});
