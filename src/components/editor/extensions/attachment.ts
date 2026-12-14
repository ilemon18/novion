import { Node, mergeAttributes } from "@tiptap/react";
import { api, assetUrl, errorMessage, remoteAssetBase } from "@/lib/tauri";
import { formatBytes } from "@/lib/export-actions";
import { t } from "@/i18n";
import { useUi } from "@/store/ui";

function fileNameOf(src: string): string {
  return src.split("/").pop() ?? "";
}

function displayName(attrs: Record<string, unknown>): string {
  const name = String(attrs.name ?? "").trim();
  if (name) return name;
  const fromPath = fileNameOf(String(attrs.src ?? "")).trim();
  return fromPath || t("Attachment");
}

function extensionLabel(name: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(name);
  return (match?.[1] ?? "file").toUpperCase().slice(0, 5);
}

/**
 * A non-image file stored under `assets/` and referenced by relative path.
 *
 * The node is an atom like a bookmark: the file bytes never enter the document
 * JSON. Clicking opens the file with the OS default application (locally) or
 * through the paired workspace's asset proxy (remote), and the block can be
 * deleted without touching the bytes until the next save retires them.
 */
export const Attachment = Node.create({
  name: "attachment",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      src: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-src") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-src": String(attributes.src ?? ""),
        }),
      },
      name: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-name") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-name": String(attributes.name ?? ""),
        }),
      },
      size: {
        default: 0,
        parseHTML: (element: HTMLElement) => Number(element.getAttribute("data-size")) || 0,
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-size": String(Number(attributes.size) || 0),
        }),
      },
      mime: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-mime") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({
          "data-mime": String(attributes.mime ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-attachment]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-attachment": "" })];
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let current = node;

      const dom = document.createElement("div");
      dom.className = "attachment-block";
      dom.setAttribute("data-attachment", "");
      dom.contentEditable = "false";

      const badge = document.createElement("span");
      badge.className = "attachment-ext";

      const info = document.createElement("div");
      info.className = "attachment-info";

      const name = document.createElement("div");
      name.className = "attachment-name";

      const meta = document.createElement("div");
      meta.className = "attachment-meta";

      info.append(name, meta);

      const open = document.createElement("button");
      open.type = "button";
      open.className = "attachment-open";
      open.textContent = t("Open");
      open.title = t("Open attachment");

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-remove";
      remove.textContent = "×";
      remove.title = t("Remove attachment");

      dom.append(badge, info, open, remove);

      const openFile = async () => {
        const rel = String(current.attrs.src ?? "");
        if (!rel) return;
        try {
          if (remoteAssetBase()) {
            await api.openUrl(await assetUrl(rel));
          } else {
            await api.openAttachment(rel);
          }
        } catch (err) {
          useUi
            .getState()
            .notify(errorMessage(err), { tone: "error", timeout: 7000 });
        }
      };

      for (const target of [info, open]) {
        target.addEventListener("mousedown", (event) => event.preventDefault());
        target.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void openFile();
        });
      }

      remove.addEventListener("mousedown", (event) => event.preventDefault());
      remove.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const pos = typeof getPos === "function" ? getPos() : null;
        if (pos == null) return;
        editor.view.dispatch(
          editor.view.state.tr.delete(pos, pos + current.nodeSize),
        );
      });

      const sync = () => {
        const label = displayName(current.attrs);
        const size = Number(current.attrs.size) || 0;
        const ext = extensionLabel(label);
        badge.textContent = ext;
        name.textContent = label;
        name.title = label;
        meta.textContent = size > 0 ? `${ext} · ${formatBytes(size)}` : ext;
      };

      sync();

      return {
        dom,
        update: (updated) => {
          if (updated.type !== current.type) return false;
          current = updated;
          sync();
          return true;
        },
        stopEvent: (event) => {
          const target = event.target as globalThis.Node | null;
          return !!target && (info.contains(target) || open.contains(target) || remove.contains(target));
        },
        ignoreMutation: () => true,
      };
    };
  },
});
