import type { Editor } from "@tiptap/react";
import { api, assetUrl, fileToBase64 } from "@/lib/tauri";
import { t } from "@/i18n";

/**
 * File pipeline: bytes travel to Rust as base64, land in
 * ~/Documents/Novion/assets/<id>.<ext>, and the document keeps only the
 * relative path (`assets/x.png` / `assets/att_x.pdf`) so the workspace stays
 * portable. At render time relative paths are expanded into asset:// URLs.
 *
 * Images and attachments share the same storage and garbage-collection path;
 * only the editor node and the Rust extension validation differ.
 */
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|heic)$/i;

export function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_NAME_RE.test(file.name);
}

export async function uploadImage(file: File | Blob, nameHint: string) {
  const base64 = await fileToBase64(file);
  const asset = await api.saveAsset(nameHint || "image.png", base64);
  return { rel: asset.rel, url: await assetUrl(asset.rel) };
}

export async function uploadAttachment(file: File) {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      t("File is too large (max {size})", { size: "50 MB" }),
    );
  }
  const base64 = await fileToBase64(file);
  return api.saveAttachment(file.name || "attachment", base64);
}

type NodeJson = Record<string, unknown>;

async function nodeForFile(file: File): Promise<NodeJson> {
  if (isImageFile(file)) {
    const name = file.name || "image.png";
    const { url } = await uploadImage(file, name);
    // no description is written: the image is identified by its file only
    return { type: "image", attrs: { src: url, width: 100, caption: "" } };
  }
  const asset = await uploadAttachment(file);
  return {
    type: "attachment",
    attrs: {
      src: asset.rel,
      name: file.name || "attachment",
      size: file.size,
      mime: file.type || "",
    },
  };
}

/**
 * Uploads and inserts every file in one batch. A single insertion keeps the
 * drop order intact and produces one undo step; a failed upload does not stop
 * the files that succeeded, but the first error is still surfaced.
 */
export async function insertFiles(editor: Editor, files: File[], pos?: number) {
  if (!files.length) return;

  const nodes: NodeJson[] = [];
  let firstError: unknown = null;
  for (const file of files) {
    try {
      nodes.push(await nodeForFile(file));
    } catch (err) {
      firstError ??= err;
    }
  }

  if (nodes.length) {
    const chain = editor.chain().focus();
    if (pos != null) chain.insertContentAt(pos, nodes).run();
    else chain.insertContent(nodes).run();
  }
  if (firstError) throw firstError;
}

function pickFiles(editor: Editor, accept?: string) {
  const input = document.createElement("input");
  input.type = "file";
  if (accept) input.accept = accept;
  input.multiple = true;
  input.onchange = () => {
    const files = Array.from(input.files ?? []);
    if (files.length) void insertFiles(editor, files);
  };
  input.click();
}

export function pickImage(editor: Editor) {
  pickFiles(editor, "image/*");
}

/** Opens the system picker for any supported attachment; images still become images. */
export function pickAttachment(editor: Editor) {
  pickFiles(editor);
}
