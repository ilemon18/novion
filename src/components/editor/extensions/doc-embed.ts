import { Node, mergeAttributes } from "@tiptap/react";
import { DOMSerializer } from "@tiptap/pm/model";
import { api } from "@/lib/tauri";
import { useWorkspace } from "@/store/workspace";
import { absolutizeContent } from "../doc-content";
import { onDocSaved } from "../doc-events";
import { DOC_LINK_PREFIX } from "./doc-link";
import { t } from "@/i18n";

/**
 * An embedded note, shown read-only inside the host document.
 *
 * The block stores only `docId` (plus the `href` every link surface already
 * understands, so backlinks and exports work without a second format) and the
 * title at insertion time. The body is rendered from the target document's
 * current JSON with the editor's own schema, so callouts, toggles, tables and
 * task lists keep their normal appearance without a second editor instance.
 *
 * Nested embeds render through `renderHTML` (a plain link chip), which caps the
 * recursion at one level: A→B is fine, A→B→A cannot loop.
 */
export const DocEmbed = Node.create({
  name: "docEmbed",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      docId: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-doc-embed") || "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-doc-embed": String(attributes.docId ?? ""),
        }),
      },
      href: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-href"),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.href ? { "data-href": String(attributes.href) } : {},
      },
      title: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          element.getAttribute("data-title") || element.textContent || "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-title": String(attributes.title ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-doc-embed]" }];
  },

  renderHTML({ HTMLAttributes, node }) {
    const title = String(node.attrs.title || "").trim() || t("Embedded note");
    return ["div", mergeAttributes(HTMLAttributes, { class: "doc-embed-fallback" }), title];
  },

  addNodeView() {
    return ({ node, editor }) => {
      let current = node;
      let disposed = false;

      const dom = document.createElement("div");
      dom.className = "doc-embed";
      dom.contentEditable = "false";
      dom.dataset.docEmbed = String(node.attrs.docId ?? "");

      const head = document.createElement("div");
      head.className = "doc-embed-head";

      const open = document.createElement("button");
      open.type = "button";
      open.className = "doc-embed-open";
      open.textContent = String(node.attrs.title || "").trim() || t("Embedded note");
      open.addEventListener("click", () => {
        const id = String(current.attrs.docId ?? "");
        if (id) useWorkspace.getState().reveal(id);
      });

      const badge = document.createElement("span");
      badge.className = "doc-embed-badge";
      badge.textContent = t("Embedded note");

      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "doc-embed-button";
      refresh.title = t("Refresh");
      refresh.setAttribute("aria-label", t("Refresh"));
      refresh.textContent = "↻";
      refresh.addEventListener("click", () => void load());

      head.append(open, badge, refresh);
      dom.append(head);

      const body = document.createElement("div");
      body.className = "doc-embed-body";
      dom.append(body);

      const unavailable = () => {
        body.replaceChildren();
        const empty = document.createElement("div");
        empty.className = "doc-embed-empty";
        empty.textContent = t("Note unavailable");
        body.append(empty);
      };

      const load = async () => {
        const id = String(current.attrs.docId ?? "");
        if (!id) {
          unavailable();
          return;
        }
        try {
          const doc = await api.readDoc(id);
          if (disposed) return;
          const root = useWorkspace.getState().rootPath;
          const content = absolutizeContent(doc.content, root);
          const parsed = editor.schema.nodeFromJSON(content as never);
          const fragment = DOMSerializer.fromSchema(editor.schema).serializeFragment(
            parsed.content,
          );
          body.replaceChildren(fragment);
          if (doc.title.trim()) {
            open.textContent = doc.title;
            dom.dataset.title = doc.title;
          }
        } catch {
          if (!disposed) unavailable();
        }
      };

      const unsubscribe = onDocSaved((id) => {
        if (id === String(current.attrs.docId ?? "")) void load();
      });
      const onFocus = () => void load();
      window.addEventListener("focus", onFocus);
      void load();

      return {
        dom,
        update(updated) {
          if (updated.type !== current.type) return false;
          const changed = updated.attrs.docId !== current.attrs.docId;
          const titleChanged = updated.attrs.title !== current.attrs.title;
          current = updated;
          if (titleChanged && String(updated.attrs.title || "").trim()) {
            open.textContent = String(updated.attrs.title);
          }
          if (changed) void load();
          return true;
        },
        selectNode() {
          dom.classList.add("is-selected");
        },
        deselectNode() {
          dom.classList.remove("is-selected");
        },
        destroy() {
          disposed = true;
          unsubscribe();
          window.removeEventListener("focus", onFocus);
        },
        // the block is an atom; keep the selection out of the rendered copy
        stopEvent: (event: Event) =>
          event.target instanceof Element && !!event.target.closest("button"),
        ignoreMutation: () => true,
      };
    };
  },
});

export function docEmbedAttrs(docId: string, title: string) {
  return { docId, title, href: `${DOC_LINK_PREFIX}${docId}` };
}
