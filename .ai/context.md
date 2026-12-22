# Novion - AI Context

> Quick reference for AI agents. For full project docs, see [../README.md](../README.md)

## Project Overview

**Tech**: Tauri 2 + React 18 + Rust | **Type**: Local-first note-taking app (Notion-like blocks)

**Stack**: Zustand + Tailwind v4 + TipTap/ProseMirror (frontend) | tokio async fs (backend)

## File Navigation Map

| What | Where |
|------|-------|
| **Sidebar UI** | `src/components/sidebar/Sidebar.tsx`, `TreeList.tsx`, `TreeRow.tsx` |
| **Sidebar menus** | `src/components/sidebar/node-actions.ts` (one action list for `⋮` + right-click), `NodeContextMenu.tsx`, `src/components/ui/float-menu.tsx` (fixed-position, no popper) |
| **Agent panel** | `src/components/agent/AgentSidebar.tsx`, `src/store/agent.ts`, `src/components/settings/AgentSection.tsx` — workspace-level third column; default-on `features.agent` |
| **New-node targets** | `src/lib/tree-targets.ts` (system groups / trash / archive never host new nodes) |
| **In-app updates** | `src-tauri/src/update.rs` (GitHub Releases check/download/install), `src/store/update.ts` (state machine + opt-in auto check/download), `src/lib/update-view.ts` (one status → label/icon/tone mapping), `src/components/editor/UpdateButton.tsx`, `src/components/settings/AboutSection.tsx` (the "Automatic updates" switch) |
| **Editor UI** | `src/components/editor/DocView.tsx`, `DocEditor.tsx`, `DocTitle.tsx`, `DocRecovery.tsx` (corrupt-document recovery panel) |
| **Comments** | `src-tauri/src/comments.rs` (per-doc threads, remote-routed), `src/store/comments.ts`, `src/components/editor/CommentsPanel.tsx`, `src/lib/comment-anchor.ts` (anchor → range mapping) |
| **Document tabs** | `src/components/editor/tabs/` (`DocTabHost`, `TabBar`, `TabItem`, `TabContextMenu`), `src/store/tabs.ts`, `src/lib/tabs-state.ts`, `src/lib/tab-actions.ts` |
| **Slash menu** | `src/components/editor/SlashMenu.tsx`, `extensions/slash-command.ts` |
| **Block types** | `src/components/editor/slash-items.ts` (`SLASH_ITEMS` registry) |
| **Inline formatting** | `src/components/editor/EditorBubbleMenu.tsx` (portal + placement), `bubble/` — `body.tsx` (composition), `parts.tsx` (ToolButton/Panel/Sep), `blocks.tsx`, `colors.tsx`, `link.tsx`, `table.tsx`, `signature.ts` (re-render fingerprint) |
| **Custom nodes** | `src/components/editor/extensions/` — `callout`, `toggle`, `toc`, `bookmark`, `attachment`, `math`, `image` (resize/caption), `code-block` (language picker) |
| **Shortcuts** | `src/lib/keybindings.ts` (single registry; `shortcutHint()` feeds the palette) |
| **Command palette** | `src/components/CommandPalette.tsx`, `src/lib/commands.ts` |
| **Find / replace** | `src/components/editor/FindBar.tsx` |
| **Version history** | `src/components/editor/VersionHistoryDialog.tsx`, `src-tauri/src/history.rs` |
| **File handling** | `src/components/editor/image-insert.ts` (paste/drop → images + attachments), `extensions/attachment.ts` (file block, OS open) |
| **Content transform** | `src/components/editor/doc-content.ts` (assets/... ↔ asset:// URL) |
| **Save queue** | `src/lib/save-scheduler.ts` (debounce, single-flight, retry) |
| **Workspace state** | `src/store/workspace.ts` (tree, CRUD actions, `rev` conflict refresh, fatal storage state) |
| **Storage unavailable UI** | `src/components/StorageUnavailable.tsx` (blocking iCloud-unavailable screen; explicit local fallback) |
| **UI state** | `src/store/ui.ts` (theme mode, locale, interface font (`--font-ui`, shell + document), body size, feature flags, `autoUpdate` preference, sidebar width, dialogs) |
| **IPC layer** | `src/lib/tauri.ts` (typed invoke wrappers) |
| **Data models** | `src-tauri/src/models.rs` (camelCase serialization) |
| **Rust commands** | `src-tauri/src/lib.rs` (registration) |
| **Path logic** | `src-tauri/src/paths.rs` (~/Documents/Novion, id validation, path traversal protection, backup/corrupt paths, fail-closed iCloud resolver) |
| **Workspace ops** | `src-tauri/src/workspace.rs` (workspace.json CRUD, `rev` CAS, `.bak` recovery, per-root async write lock) |
| **Doc ops** | `src-tauri/src/docs.rs` (read/save; `doc_corrupt`/`doc_deleted` guards; mtime+len stamps plus body digest; per-document write lock; `.bak` recovery) |
| **Asset ops** | `src-tauri/src/assets.rs` (save images + attachments; delayed `.trash` retirement; scans docs + history) |
| **Notion sync** | `src-tauri/src/notion.rs` (token, HTTP, errors), `notion_blocks.rs` (TipTap → Notion), `notion_sync.rs` (one-way Novion → Notion mirror: incremental/forced body push, trash propagation, self-healing sync root, 已归档 folder) |
| **Notion UI** | `src/components/settings/NotionSection.tsx`, `src/store/notion.ts` |
| **MCP server** | `src-tauri/src/mcp.rs` (18 tools, stateless Streamable HTTP, bearer auth), `src-tauri/src/config.rs` (`mcpPort` / `mcpToken`), `src/components/settings/McpSection.tsx`, `src/lib/tauri.ts` |
| **Agent backend** | `src-tauri/src/agent/` — env/local model discovery, OpenAI-compatible/Anthropic/Gemini adapters, provider/chat store, MCP-backed orchestration and per-write approval |
| **LAN sharing** | `src-tauri/src/remote/` — `mod.rs` (commands, session, pairing lifecycle), `store.rs` (config, token hashes, CA/cert), `server.rs` (HTTPS routes, RPC dispatch), `client.rs` (pair/hello/pinned RPC), `discovery.rs` (mDNS), `asset_proxy.rs` (client image proxy); `src/store/remote.ts`, `src/components/settings/SharingSection.tsx`, `src/lib/tauri.ts` |
| **Atomic writes** | `src-tauri/src/atomic.rs` (temp → fsync → rename) |
| **Error types** | `src-tauri/src/error.rs` (structured {code, message}) |

## Core Rules

### Frontend
- **State**: Zustand only, NO editor state in store
- **Style**: Tailwind CSS v4 only, NO inline styles or CSS-in-JS
- **Editor**: TipTap instance in `useRef`, `shouldRerenderOnTransaction: false`
- **Performance**: Input path must not trigger React re-renders

### Backend
- **Async**: File-touching commands are `async` and use `tokio::fs`
- **Atomicity**: All writes via `atomic.rs` (temp → flush+sync_all → rename)
- **Path safety**: NO hardcoded paths, derive from `document_dir()`, validate ids
- **Errors**: Always `Result<T, AppError>`, NO `unwrap()`/`expect()`
- **Stability**: workspace writes use `rev` compare-and-swap; document saves use `(mtime, len)` as a fast path and a SHA-256 body digest to tell a real edit from a metadata/title touch, and never recreate a file deleted elsewhere; corrupt files return `doc_corrupt` and open `DocRecovery`, never an empty editable body.
- **Recovery**: workspace/doc `.bak` files are one generation; assets are retired to `assets/.trash` for 7 days, and history snapshots keep image refs alive.
- **Serialization**: `#[serde(rename_all = "camelCase")]` for JS interop

### IPC Pattern
```rust
// lib.rs - register command
.invoke_handler(tauri::generate_handler![
    commands::my_command,
])

// Implementation in workspace.rs/docs.rs/assets.rs
pub async fn my_command(param: String) -> Result<Data, AppError> {
    // tokio::fs operations
}
```

```typescript
// tauri.ts - type-safe wrapper
export async function myCommand(param: string): Promise<Data> {
  return invoke('my_command', { param });
}
```

## Verification

Follow `AGENTS.md`: headless only, run what covers the change
(`pnpm build`, `pnpm test`, `pnpm check:i18n`, Rust
`cargo check --tests` while iterating and `cargo test --lib` as the final pass).
No app launch or UI driving unless the user asks.

## Common Tasks

### Add Rust Command
1. Backend: `workspace.rs`/`docs.rs`/`assets.rs` → implement function
2. Register: `lib.rs` → add to `invoke_handler![...]`
3. Model: `models.rs` → define struct if needed
4. Frontend: `lib/tauri.ts` → add typed wrapper
5. State: `store/workspace.ts` → add action if needed

### Add Block Type
1. `slash-items.ts` → add to `SLASH_ITEMS` array
2. `slash-command.ts` → handle insertion logic if custom
3. TipTap extension → add to `useEditor({ extensions: [...] })` if new node type

### Add Asset Type
1. `image-insert.ts` → add MIME handling / editor node
2. `assets.rs` → add file extension validation and `collect_asset_refs` handling
3. `doc-content.ts` → add URL transform if the node stores `attrs.src`
4. `markdown.rs` → Markdown/HTML export + `document_text` for search

## Critical Gotchas

### Editor Performance
- **NEVER** put TipTap editor instance in Zustand store (causes massive re-renders)
- **NEVER** set `shouldRerenderOnTransaction: true` (input lag)
- Editor updates only touch: local ref + save scheduler

### Save Scheduler
- **Debounce**: 600ms after last edit, max 2s forced flush
- **Single-flight**: Same doc writes are strictly serialized (no race conditions)
- **Snapshot**: Saves the content at flush time, not current content (no cross-doc contamination)

### Data Integrity
- **workspace.json**: Single source of truth, atomic rewrites only
- **Document files**: Must match workspace nodes, use atomic writes
- **Path traversal**: All paths validated in `paths.rs`, never trust input

### MCP
- **Loopback only**: the settings-managed public server binds to `127.0.0.1` and never starts with the app. Agent runs may start a separate ephemeral `:0` internal MCP listener with a random in-memory token; it reuses the same tool router and never changes the public MCP settings.
- **Tools only**: note and folder tools plus a `sync_notion` trigger for the Settings mirror; no resources, prompts, permanent delete, history, or asset upload
- **Revisions**: `get_note` returns an opaque `revision`; `update_note` requires `expected_revision` and replaces the full body
- **Remote lock**: MCP settings are blocked while connected to a shared workspace

### Remote workspace
- **Routing**: `workspaceInvoke` in `src/lib/tauri.ts` sends workspace commands through `remote_call`; local-only wrappers reject with `remote_unsupported`
- **Not routed**: storage, Notion/MCP settings, import/export/reveal, opening attachments, app updates; permanent delete and empty Trash are refused by the host
- **Config files**: host `sharing.json` + `remote-identity/`; client `remote.json`; app config directory, private permissions on macOS/Linux
- **Conflicts**: tree mutations are serialized on the host; document bodies use the mtime fast path plus a body digest, and same-document writes share a backend lock. Not real-time co-editing.

### macOS
- **Path**: `~/Documents/Novion` is standard, created on first run
- **Asset protocol**: `asset://` URL requires Tauri scope config in `tauri.conf.json`

## Architecture

```
React Components → Zustand Store → lib/tauri.ts
         ↓ Tauri IPC (JSON)
lib.rs → workspace/docs/assets.rs
         ↓
    tokio::fs (atomic writes)
         ↓
~/Documents/Novion/{workspace.json, docs/*.json, assets/*}
```

**Example flow** (save document):
`DocEditor` → `onUpdate` → `save-scheduler` (debounce 600ms) → `tauri.saveDoc()` → `lib.rs` → `docs::save_doc()` (atomic write) → disk

**Example flow** (create folder):
`Sidebar` → `workspace.createFolder()` → `tauri.createFolder()` → `workspace::create_folder()` (read → modify → atomic write workspace.json) → return updated workspace → store.apply()

## Data Format

**workspace.json** (flat array + parentId + order):
```json
{
  "version": 1,
  "updatedAt": 1793774958391,
  "nodes": [
    { "id": "d_...", "kind": "doc", "name": "Title", "parentId": null, "order": 0, ... }
  ]
}
```

**docs/<id>.json** (TipTap JSON):
```json
{
  "id": "d_...",
  "title": "Title",
  "content": { "type": "doc", "content": [/* ProseMirror blocks */] }
}
```

**Image paths**: Stored as `assets/img_xxx.png`, loaded as `asset://localhost/assets/img_xxx.png`

## Dependencies

**Runtime**: None (standalone .app)
**Build**: Node 20+, pnpm, Rust 1.88+, Xcode CLI (macOS). See `docs/development.md`.
**Key libs**: zustand, @tiptap/react, lucide-react (frontend) | tokio, serde, tauri (backend)

## Packaging & Updates

**Packaging**: `pnpm app:build` (macOS) / `pnpm app:build:win` produce a debug
bundle in `release/`; `pnpm app:release` builds the release artifacts. Details:
`docs/development.md`. Never run from `src-tauri/target/`.

**Updates**: `update_check` reads `latest.json` from the release CDN (no API
quota) and only falls back to the GitHub REST API when a release has no
manifest. `update_download` verifies size + SHA-256; `update_install` swaps the
bundle through a detached helper and writes `update-pending.json`, which
`update_startup_report` reads on the next launch. Version comparison is semver
with a downgrade guard; only a manual check passes `deep`.

**Automatic updates are opt-in** (Settings → About, default off,
`useUi.autoUpdate` / `novion:auto-update`). When enabled, a launch checks and
downloads a newer bundle, then stops at "restart to update" — install/restart is
always an explicit click. `is_debug_build` makes dev builds skip all launch-time
update work; the About page still offers the manual flow.

---

**Last updated**: 2026-12-15
