import { useTabs } from "@/store/tabs";
import { formatShortcut } from "@/lib/platform";
import { bodyTerm } from "@/lib/search-preview";
import { docText } from "@/lib/doc-text";
import { moveSelection } from "@/lib/list-navigation";
import { isImeKey } from "@/lib/use-ime-safe-input";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowRight, FileText, Loader2, Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { api, errorMessage, type SearchHit } from "@/lib/tauri";
import { isTrashed, useWorkspace, type TreeNode } from "@/store/workspace";
import { useUi } from "@/store/ui";
import { cn } from "@/lib/utils";
import { t, useT } from "@/i18n";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Free-text part of a query: filters (`path:`, …) are not highlighted. */
function textTerms(query: string): string[] {
  const out: string[] = [];
  for (const word of query.split(/\s+/)) {
    if (!word) continue;
    // filters that scope the search are not part of what gets highlighted
    if (/^(path|in|folder|updated|before|after):/i.test(word)) continue;
    const term = word.replace(/^title:/i, "").replace(/^"|"$/g, "");
    if (term) out.push(term);
  }
  return out;
}

/** Wraps query terms in `<mark>` so hits are visible at a glance. */
function Highlight({ text, query }: { text: string; query: string }) {
  const terms = textTerms(query);
  if (!terms.length || !text) return <>{text}</>;
  const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(re);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-[2px] bg-brand/20 px-[1px] text-inherit">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

/** `A / B / C` for one document, walking its parent chain once. */
function breadcrumbOf(nodes: Record<string, TreeNode>, id: string): string {
  const names: string[] = [];
  let cur = nodes[id];
  let guard = 0;
  while (cur?.parentId && guard++ < 64) {
    const parent = nodes[cur.parentId];
    if (!parent || parent.builtin) break;
    names.unshift(parent.name || t("Untitled"));
    cur = parent;
  }
  return names.join(" / ");
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onMouseDown={event => event.preventDefault()}
      onClick={onClick}
      className={cn(
        "h-7 max-w-48 truncate rounded-full border px-2.5 text-xs leading-none transition-colors",
        active
          ? "border-brand/45 bg-brand-soft text-brand"
          : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

export function SearchDialog() {
  useT();
  const open = useUi((s) => s.searchOpen);
  const tabs = useUi(s => s.features.tabs);
  const setOpen = useUi((s) => s.setSearchOpen);
  const reveal = useWorkspace((s) => s.reveal);
  const [error, setError] = useState("");
  const selectedId = useWorkspace((s) => s.selectedId);
  const setFindSeed = useUi((s) => s.setFindSeed);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [week, setWeek] = useState(false);
  const [attempt, retry] = useState(0);
  const nodes = useWorkspace(s => s.nodes);
  const selected = selectedId ? nodes[selectedId] : undefined;
  const folder = selected?.kind === "folder" ? selected : nodes[selected?.parentId ?? ""];
  const [folderId, setFolderId] = useState("");
  const locations = useMemo(() => open ? Object.values(nodes)
    .filter(node => node.kind === "folder" && !node.builtin && !isTrashed(nodes, node.id))
    .map(node => ({ id: node.id, path: [breadcrumbOf(nodes, node.id), node.name].filter(Boolean).join(" / ") }))
    .sort((a, b) => a.path.localeCompare(b.path)) : [], [open, nodes]);
  const [titleOnly, setTitleOnly] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const scope = folderId || undefined;
  const root = useWorkspace(s => s.rootPath);
  // Queries can contain private text. Keep only successful searches for
  // the current workspace in memory, and discard them on a workspace switch.
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => setRecent([]), [root]);
  const request = JSON.stringify([root, query, scope, titleOnly, week, attempt]);
  const [completed, setCompleted] = useState("");
  const pending = loading || completed !== request;
  const results = useMemo(() => pending ? [] : hits.filter(hit => !!nodes[hit.id]).map(hit => ({
    hit, trashed: isTrashed(nodes, hit.id), crumb: breadcrumbOf(nodes, hit.id),
  })), [hits, nodes, pending]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    setActive(0);
    setTitleOnly(false);
    setFolderId("");
    setWeek(false);
    setFindSeed(null);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(raf);
      // results (and their snippets) do not need to outlive the dialog
      setHits([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // debounced search; results are ignored when a newer request has started
  useEffect(() => {
    if (!open) return;
    const token = ++seq.current;
    setLoading(true);
    setHits([]);
    setError("");
    setActive(0);
    const timer = window.setTimeout(() => {
      void api
        .searchDocs(week ? query + " updated:>7d" : query, scope, titleOnly)
        .then((res) => {
          if (token !== seq.current) return;
          setHits(res);
          setActive(0);
        })
        .catch((err) => {
          if (token !== seq.current) return;
          setError(errorMessage(err));
        })
        .finally(() => {
          if (token === seq.current) { setCompleted(request); setLoading(false); }
        });
    }, query.trim() ? 120 : 0);
    return () => { seq.current++; clearTimeout(timer); };
  }, [open, request]);

  const openHit = useCallback(
    (hit: SearchHit | undefined) => {
      if (!hit) return;
      const value = query.trim();
      if (value) setRecent(items => [value, ...items.filter(q => q !== value)].slice(0, 5));
      const term = bodyTerm(query, hit.snippet);
      setFindSeed(titleOnly ? null : term || null);
      reveal(hit.id);
      setOpen(false);
    },
    [query, titleOnly, reveal, setFindSeed, setOpen],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    // Ctrl+N/Ctrl+P page through the hits here. They must not also reach the
    // window-level shortcut handler, where Ctrl+N means "new document".
    const paging = e.key === "n" || e.key === "p";
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
      e.preventDefault();
      if (paging) e.stopPropagation();
      setActive(i => moveSelection(i, 1, results.length));
    } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
      e.preventDefault();
      if (paging) e.stopPropagation();
      setActive(i => moveSelection(i, -1, results.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (tabs && (e.metaKey || e.ctrlKey) && results[active]) {
        e.stopPropagation();
        useTabs.getState().open(results[active].hit.id);
        useUi.getState().notify(t("Opened in background tab"));
      } else openHit(results[active]?.hit);
    }
  };

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open, results]);

  useEffect(() => {
    if (active >= results.length) setActive(0);
  }, [active, results.length]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent align="top" className="w-[min(960px,calc(100vw-32px))] overflow-hidden p-0">
        <DialogTitle className="sr-only">{t("Search notes")}</DialogTitle>

        <div className="flex items-center gap-2 border-b border-border/70 px-3.5">
          <Search className="size-4.5 shrink-0 text-brand" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("Search titles and text")}
            spellCheck={false}
            className="h-11 min-w-0 flex-1 selectable bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/80"
          />
          {pending && <Loader2 className="size-4 animate-spin text-muted-foreground/60" />}
          <kbd className="hidden shrink-0 sm:block">esc</kbd>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/70 px-3.5 py-1.5">
          <select aria-label={t("All locations")} value={folderId}
            className={cn("h-7 max-w-44 rounded-full border bg-background px-2 text-xs", scope ? "border-brand/50 text-brand" : "border-border text-muted-foreground")}
            onChange={event => { setFolderId(event.target.value); inputRef.current?.focus(); }}>
            <option value="">{t("All locations")}</option>
            {locations.map(location => <option key={location.id} value={location.id}>
              {folder?.id === location.id ? t("Current folder") + " · " : ""}{location.path}
            </option>)}
          </select>
          <FilterChip
            active={week}
            onClick={() => setWeek(!week)}
          >
            {t("Last 7 days")}
          </FilterChip>
          <FilterChip active={titleOnly} onClick={() => setTitleOnly(!titleOnly)}>
            {t("Titles only")}
          </FilterChip>
          {(week || titleOnly || scope || query) && (
            <button className="rounded px-2 py-1 text-xs text-brand hover:bg-brand-soft" onClick={() => {
              setQuery(""); setWeek(false); setFolderId(""); setTitleOnly(false); inputRef.current?.focus();
            }}>{t("Clear")}</button>
          )}
          <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">{results.length || ""}{(results.length === 40 || (!query.trim() && results.length === 24)) && "+"}</span>
        </div>

        {!query && recent.length > 0 && <div className="flex items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">{t("Recent searches")}</span>
          {recent.map(value => <button key={value} title={value} className="truncate rounded bg-muted px-2 py-1 hover:text-brand"
            onClick={() => { setQuery(value); inputRef.current?.focus(); }}>{value}</button>)}
          <button className="ml-auto shrink-0 hover:text-brand" onClick={() => setRecent([])}>{t("Clear")}</button>
        </div>}
        <div className="flex min-h-0 h-[54vh]">
        <div ref={listRef} className="scroller scroll-pane min-w-0 flex-1 overflow-y-auto p-1.5">
          {error && !pending && <div role="alert" className="p-4 text-center text-sm text-destructive">
            {error} <button className="underline" onClick={() => retry(attempt + 1)}>{t("Retry")}</button>
          </div>}
          {results.length === 0 && !pending && !error && (
            <div className="px-3 py-8 text-center text-[12.5px] text-muted-foreground/70">
              {query.trim() || scope || week || titleOnly ? t("No matches") : t("No notes to search yet")}
            </div>
          )}

          {!query.trim() && results.length > 0 && (
            <div className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/70">
              {t("Recently edited")}
            </div>
          )}

          {results.map(({ hit, trashed, crumb }, index) => (
            <button
              key={hit.id}
              data-index={index}
              onFocus={() => setActive(index)}
              onMouseMove={() => setActive(index)}
              onClick={() => openHit(hit)}
              className={cn(
                "flex w-full cursor-default items-start gap-2.5 rounded-md px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/60",
                index === active ? "bg-brand-soft text-foreground" : "text-foreground/85",
              )}
            >
              <FileText
                className="mt-[3px] size-4 shrink-0 text-muted-foreground/80"
                strokeWidth={1.8}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-[13.5px] font-medium">
                    {hit.title ? (
                      <Highlight text={hit.title} query={query} />
                    ) : (
                      <span className="text-muted-foreground/70">{t("Untitled")}</span>
                    )}
                  </span>
                  {trashed && (
                    <span className="shrink-0 rounded border border-border px-1 text-[10px] text-muted-foreground">
                      {t("Trash")}
                    </span>
                  )}
                </span>
                {hit.snippet && (
                  <span className="mt-0.5 line-clamp-2 block text-[12px] leading-[1.5] text-muted-foreground">
                    <Highlight text={hit.snippet} query={query} />
                  </span>
                )}
                {crumb && (
                  <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground/90">
                    {crumb}
                  </span>
                )}
              </span>
              {index === active && (
                <ArrowRight className="mt-[3px] size-4 shrink-0 text-brand" />
              )}
            </button>
          ))}
        </div>

        {results[active] && <SearchPreview key={root + results[active].hit.id}
          hit={results[active].hit} query={query} />}
        </div>
        <div className="hidden border-t border-border/70 px-3.5 py-1.5 text-[10.5px] text-muted-foreground/70 sm:block">
          <span className="float-right">↑↓ {t("Select")}　↵ {t("Open")}{tabs && "　" + formatShortcut("⌘↵") + " " + t("Background tab")}</span>
          {t("Try")} <code className="font-mono">path:folder</code>,{" "}
          <code className="font-mono">title:heading</code>,{" "}
          <code className="font-mono">updated:&gt;7d</code>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SearchPreview({ hit, query }: { hit: SearchHit; query: string }) {
  const t = useT();
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void api.readDoc(hit.id).then(doc => {
        if (live) setContent(docText(doc.content));
      }).catch(err => { if (live) setError(errorMessage(err)); });
    }, 90);
    return () => { live = false; clearTimeout(timer); };
  }, [hit.id]);
  const term = bodyTerm(query, hit.snippet);
  const index = term ? Math.max(0, content?.toLowerCase().indexOf(term.toLowerCase()) ?? 0) : 0;
  useEffect(() => {
    ref.current?.querySelector("mark")?.scrollIntoView({ block: "center" });
  }, [content, term]);
  return <aside className="scroller hidden w-1/2 overflow-auto border-l bg-muted/25 p-5 sm:block" tabIndex={0}>
    <h2 className="mb-4 break-words text-lg font-semibold">{hit.title || t("Untitled")}</h2>
    <div ref={ref} className="selectable whitespace-pre-wrap break-words text-sm leading-7">
      {error || (content === null ? hit.snippet || t("Loading…") :
        <Highlight text={content.slice(Math.max(0, index - 2000), index + 10000) || t("(Empty document)")} query={term} />)}
    </div>
    {content && (index > 2000 || content.length > index + 10000) &&
      <p className="mt-4 text-xs text-muted-foreground">{t("Partial preview")}</p>}
  </aside>;
}
