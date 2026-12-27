import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import { docLines } from "@/lib/doc-text";
import { diffLines, type DiffLine } from "@/lib/diff";
import { api, errorMessage, type AgentToolUpdate } from "@/lib/tauri";

export function ChangePreview({ tool }: { tool: AgentToolUpdate }) {
  const t = useT();
  const { note_id: id, title, content_markdown: body } = tool.arguments;
  const [lines, setLines] = useState<DiffLine[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (tool.name !== "update_note" || typeof id !== "string") return;
    let live = true;
    void Promise.all([api.readDoc(id), typeof body === "string" ? api.parseMarkdownBody(body) : null])
      .then(([doc, next]) => {
        if (!live) return;
        const before = [doc.title, ...docLines(doc.content)];
        const after = [typeof title === "string" ? title : doc.title, ...docLines(next ?? doc.content)];
        setLines(diffLines(before, after));
      }).catch(err => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [id, body, title, tool.name]);
  const args = <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(tool.arguments, null, 2)}</pre>;
  if (tool.name !== "update_note" || typeof id !== "string") return args;
  const context = lines?.filter((line, i, all) => line.kind !== "same" ||
    all[i - 1]?.kind === "add" || all[i - 1]?.kind === "del" ||
    all[i + 1]?.kind === "add" || all[i + 1]?.kind === "del");
  return <div className="my-2 space-y-2">
    {typeof body === "string" && <p>{t("Full body replacement. Text preview excludes formatting.")}</p>}
    {error || (!lines ? t("Loading…") : <>
      <div className="break-words font-medium">{lines.find(l => l.kind !== "add")?.text || t("Untitled")}
        <span className="ml-2 font-mono">+{lines.filter(l => l.kind === "add").length} −{lines.filter(l => l.kind === "del").length}</span>
      </div>
      <div className="max-h-64 overflow-auto rounded bg-background py-1">
        {!context?.length && <p className="p-2">{t("No text changes")}</p>}
        {context?.map((line, i) => <div key={i} className={"whitespace-pre-wrap break-words px-2 py-0.5 " +
          (line.kind === "add" ? "bg-emerald-500/15" : line.kind === "del" ? "bg-destructive/15" : "text-muted-foreground")}>
          {line.kind === "add" ? "+ " : line.kind === "del" ? "− " : "  "}{line.text}
        </div>)}
      </div>
    </>)}
    <details><summary className="cursor-pointer">{t("Details")}</summary>{args}</details>
  </div>;
}
