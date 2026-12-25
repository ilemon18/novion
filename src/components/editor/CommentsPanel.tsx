import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { Check, MessageSquare, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { CommentItem } from "@/lib/tauri";
import { blockIndexAt, blockStart, selectionQuote } from "@/lib/comment-anchor";
import { useComments } from "@/store/comments";
import { useRemote } from "@/store/remote";
import { useUi } from "@/store/ui";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n";

function shortTime(ms: number, locale: string): string {
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

/**
 * Comment thread for the open document.
 *
 * The composer captures the block under the caret plus a short excerpt, so a
 * comment still points somewhere useful after the note was edited. Every
 * mutation returns the whole thread; the store swaps it in, which is also how
 * a shared host and its clients converge.
 */
export function CommentsPanel({
  docId,
  editor,
  onClose,
}: {
  docId: string;
  editor: TiptapEditor | null;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useUi((s) => s.locale);
  const items = useComments((s) => s.items);
  const loading = useComments((s) => s.loading);
  const saving = useComments((s) => s.saving);
  const lastSavedAt = useComments((s) => s.lastSavedAt);
  const error = useComments((s) => s.error);
  const add = useComments((s) => s.add);
  const setResolved = useComments((s) => s.setResolved);
  const remove = useComments((s) => s.remove);
  const remote = useRemote((s) => !!s.status?.connected);
  const [body, setBody] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const ordered = useMemo(
    () => [...items].sort((a, b) => Number(a.resolved) - Number(b.resolved) || a.createdAt - b.createdAt),
    [items],
  );

  const submit = async () => {
    const text = body.trim();
    if (!text || saving) return;
    const anchor = editor
      ? {
          block: blockIndexAt(editor.state.doc, editor.state.selection.from),
          quote: selectionQuote(
            editor.state.doc,
            editor.state.selection.from,
            editor.state.selection.to,
          ),
        }
      : null;
    if (await add(docId, text, anchor)) {
      setBody("");
      inputRef.current?.focus();
    }
  };

  const jump = (comment: CommentItem) => {
    if (!editor || !comment.anchor) return;
    const start = blockStart(editor.state.doc, comment.anchor.block);
    const end = editor.state.doc.content.size;
    editor
      .chain()
      .focus()
      .setTextSelection(Math.min(start + 1, end))
      .scrollIntoView()
      .run();
  };

  useEffect(() => {
    if (error) useUi.getState().notify(error, { tone: "error", timeout: 7000 });
  }, [error]);

  return (
    <aside className="relative z-30 flex w-[268px] shrink-0 flex-col border-l border-border/70">
      <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-border/70 pl-3 pr-[calc(0.75rem+var(--agent-space,0px))]">
        <MessageSquare className="size-4 text-muted-foreground" strokeWidth={1.8} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          {t("Comments")}
          <span className="ml-1.5 tabular-nums text-muted-foreground/70">{items.length}</span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("Close")}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="scroller scroll-pane min-h-0 flex-1 overflow-y-auto p-2">
        {loading && ordered.length === 0 && (
          <div className="px-2 py-6 text-center text-[12px] text-muted-foreground/70">
            {t("Loading…")}
          </div>
        )}
        {!loading && ordered.length === 0 && (
          <div className="px-2 py-6 text-center text-[12px] leading-relaxed text-muted-foreground/70">
            {t("No comments yet")}
          </div>
        )}

        {ordered.map((comment) => (
          <div
            key={comment.id}
            className={cn(
              "group mb-1.5 rounded-lg border px-2.5 py-2 transition-colors",
              comment.resolved
                ? "border-border/60 bg-muted/25 opacity-70"
                : "border-border/80",
            )}
          >
            <div className="flex items-baseline gap-1.5 text-[10.5px] text-muted-foreground">
              <span className="min-w-0 truncate font-medium text-foreground/80">
                {comment.author}
              </span>
              <span className="shrink-0">{shortTime(comment.createdAt, locale)}</span>
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed">
              {comment.body}
            </p>
            {comment.anchor?.quote ? (
              <button
                type="button"
                onClick={() => jump(comment)}
                className="mt-1.5 block w-full truncate border-l-2 border-brand/40 pl-2 text-left text-[11px] italic text-muted-foreground hover:text-foreground"
                title={comment.anchor.quote}
              >
                {comment.anchor.quote}
              </button>
            ) : null}
            <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              <button
                type="button"
                disabled={saving}
                onClick={() => void setResolved(docId, comment.id, !comment.resolved)}
                className="flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {comment.resolved ? (
                  <>
                    <RotateCcw className="size-3" /> {t("Reopen")}
                  </>
                ) : (
                  <>
                    <Check className="size-3" /> {t("Resolve")}
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void remove(docId, comment.id)}
                aria-label={t("Delete")}
                className="ml-auto flex size-5 items-center justify-center rounded text-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3" />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="shrink-0 border-t border-border/70 p-2">
        <textarea
          ref={inputRef}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
          rows={3}
          maxLength={4000}
          placeholder={t("Write a comment")}
          className="w-full resize-none rounded-md border border-border bg-transparent px-2 py-1.5 text-[12.5px] leading-relaxed outline-none placeholder:text-muted-foreground/60 focus:border-brand/50"
        />
        <div className="mt-1.5 flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground/60">
            {saving
              ? t("Saving…")
              : remote
                ? t("Synced to host")
                : lastSavedAt
                  ? `${t("Saved")} · ${shortTime(lastSavedAt, locale)}`
                  : ""}
          </span>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!body.trim() || saving}
            className="flex items-center gap-1 rounded-md bg-brand px-2 py-1 text-[11px] font-medium text-white disabled:opacity-40"
          >
            <Send className="size-3" />
            {t("Send")}
          </button>
        </div>
      </div>
    </aside>
  );
}
