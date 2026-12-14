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
| **New-node targets** | `src/lib/tree-targets.ts` (system groups / trash / archive never host new nodes) |
| **In-app updates** | `src-tauri/src/update.rs` (GitHub Releases check/download/install), `src/store/update.ts` (state machine), `src/lib/update-view.ts` (one status → label/icon/tone mapping, shared by both buttons), `src/components/editor/UpdateButton.tsx` |
| **Editor UI** | `src/components/editor/DocView.tsx`, `DocEditor.tsx`, `DocTitle.tsx`, `DocRecovery.tsx` (corrupt-document recovery panel) |
| **Document tabs** | `src/components/editor/tabs/` (`DocTabHost`, `TabBar`, `TabItem`, `TabContextMenu`), `src/store/tabs.ts`, `src/lib/tabs-state.ts`, `src/lib/tab-actions.ts` |
| **Slash menu** | `src/components/editor/SlashMenu.tsx`, `extensions/slash-command.ts` |
| **Block types** | `src/components/editor/slash-items.ts` (23 types) |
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
| **UI state** | `src/store/ui.ts` (theme mode + palette, interface font (`--font-ui`, shell + document), body size, feature flags, sidebar width, dialogs) |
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
- **Async**: All file ops use `tokio::fs`, all commands are `async`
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

## Verification & Testing

Verify headlessly. Run only what covers the change:

| Changed | Run |
|---------|-----|
| TS/React UI code | `pnpm build` (tsc --noEmit + vite build) |
| Frontend logic | `pnpm test` (vitest) |
| Rust (`src-tauri/`), iterating | `cargo check --tests --manifest-path src-tauri/Cargo.toml` |
| Rust (`src-tauri/`), final pass | `cargo test --lib --manifest-path src-tauri/Cargo.toml` |
| User-facing strings | `pnpm check:i18n` |

### Do not GUI-test by default

- **No app launch unless asked**: do not run `pnpm app:dev` / `pnpm app:build`,
  and do not drive the UI (clicks, screenshots, Playwright, tauri-driver,
  cua-driver) unless the user explicitly requests GUI or manual testing.
- Hand-off evidence is the automated result: report the commands you ran and
  anything you skipped.
- If something truly cannot be verified headlessly, state why and ask before
  opening the app.
- When GUI testing *is* requested: exercise the named flow with `pnpm app:dev`,
  then stop the process. Never launch from `src-tauri/target/`.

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
- **Loopback only**: binds to `127.0.0.1`; never starts with the app
- **Tools only**: note and folder tools plus a `sync_notion` trigger for the Settings mirror; no resources, prompts, permanent delete, history, or asset upload
- **Revisions**: `get_note` returns an opaque `revision`; `update_note` requires `expected_revision` and replaces the full body
- **Remote lock**: MCP settings are blocked while connected to a shared workspace

### Remote workspace
- **Routing**: `workspaceInvoke` in `src/lib/tauri.ts` sends workspace commands through `remote_call`; local-only wrappers reject with `remote_unsupported`
- **Blocked remotely**: permanent delete/empty Trash, storage, Notion, MCP, import/export/reveal, updates, sharing config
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
`DocEditor` → `onUpdate` → `save-scheduler` (debounce 600ms) → `tauri.saveDoc()` → `commands::save_doc()` → `docs::save_doc()` (atomic write) → disk

**Example flow** (create folder):
`Sidebar` → `workspace.createFolder()` → `tauri.createFolder()` → `commands::create_folder()` → `workspace::create_folder()` (read → modify → atomic write workspace.json) → return updated workspace → store.apply()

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
**Build**: Node 18+, pnpm, Rust 1.70+, Xcode CLI (macOS)
**Key libs**: zustand, @tiptap/react, lucide-react (frontend) | tokio, serde, tauri (backend)

## Debug

**Frontend**: DevTools in `pnpm app:dev` (only when the user asks for GUI debugging)
**Backend**: `eprintln!("[DEBUG] {:?}", var);` or `dbg!(var);`
**IPC**: Log in `tauri.ts` wrapper
**Tests**: see [Verification & Testing](#verification--testing)

**Packaging**: only the debug build is shipped, and it always lands in `release/`:
`Novion-debug.app` on macOS (`pnpm app:build`), `Novion-debug-setup.exe` on Windows
(`pnpm app:build:win` — NSIS, per-user). Both scripts end in `scripts/collect-app.mjs`, which
copies the bundle out of `src-tauri/target/debug/bundle/` and replaces the previous copy. No
cross-compile: each platform builds its own artifact. Never open the app from
`src-tauri/target/` directly.

**Updates**: `update_check` first reads the `latest.json` release asset
(`releases/latest/download/latest.json`, written by `scripts/make-latest-json.mjs` in the
release job) — served by the release CDN, so it costs **no** GitHub API quota. Only when a
release has no manifest does it fall back to `api.github.com/repos/ilemon18/novion/releases/latest`
(60 req/h/IP unauthenticated). No release yet ⇒ `hasRelease: false`, so the header button stays
hidden. Assets are `novion-macos-X.Y.Z.dmg` / `novion-win-X.Y.Z.exe`; `latest.json` also carries
size + SHA-256, which `update_download` verifies before the bundle can be installed. The
repository must be public — an unauthenticated request cannot read a private repo's releases.
`latest.json` is never committed: it describes one specific build.

**Version comparison** is `compare_versions` / `is_newer` in `update.rs` (semver precedence:
numbers compare as numbers, a release beats its prerelease, `+build` is ignored). Two guards keep
it from ever going backwards: GitHub's `latest` pointer follows *publishing* order, so a hotfix
released for an old line makes `latest.json` point at a lower version — a **manual** check
(`update_check(deep)`) then also reads `releases?per_page=30` and takes the highest published
stable version, while the startup check stays quota-free; and `update_install` refuses a bundle
whose version is older than the running build (`update_downgrade`).

**Installing an update** (`update_install`) never guesses. It writes `update-pending.json` (the
version it asked for) and starts a detached helper — `/bin/sh` on macOS, PowerShell on Windows —
which waits for this process to exit, verifies the unpacked bundle's version, swaps it in, and
reopens the app, including reopening the *old* build when any step fails. `update_startup_report` reads that marker on the next launch, so an
installer that ran and changed nothing says so instead of looking like nothing happened.
macOS installs into the running bundle when its folder is writable, otherwise into `/Applications`
then `~/Applications` — an app opened from the downloaded dmg (a read-only volume, or a Gatekeeper
`AppTranslocation` path) updates itself instead of falling back to "show in Finder"; the stale copy
moves to the Trash. Windows runs the NSIS installer through a generated `.bat` (`/S /D=<dir>`, last
and unquoted), waits for it, and only then relaunches. A build under `src-tauri/target/` is never
replaced by a release bundle. The UI has exactly these states and one button each:
`检查更新 → 下载更新 → 42% → 重启更新 → 正在安装…`, plus `重试` on failure.

## Performance Notes

- Vite code-splitting: TipTap (~143KB gz) loads only when opening first doc
- Virtual scrolling: Sidebar activates at 200+ nodes
- Lazy loading: Documents load on-demand, not at app start
- Zero I/O input: Typing doesn't touch filesystem until debounce fires

---

**Last updated**: 2026-11-30
