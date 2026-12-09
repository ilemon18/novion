# MCP server

Novion can run an optional Model Context Protocol (MCP) server so a local AI
client can search, read, create, edit, and organize notes and folders in the
active workspace.

The listener is local-only. It binds to `127.0.0.1`, does not start with
Novion, and stops when you press **Stop server** or quit the app. It is
available only while Novion is running.

## Overview

- The server works on the workspace that is currently open, including an iCloud
  workspace.
- It uses **stateless** MCP Streamable HTTP and returns JSON responses. It never
  stores a client session.
- It advertises **tools only** — there are no MCP resources or prompts.
- Bearer-token authentication is optional and off by default. Turn on
  **Require access token** to require it.
- The server is not exposed over the LAN. Another computer cannot connect to
  this MCP endpoint directly.

## Session model

Novion runs the MCP transport without sessions. Each request is complete on its
own: the server does not create a session worker, request cache, or event stream
when a client calls `initialize`, and it does not write anything into a session
map. The `Mcp-Session-Id` response header is absent, and clients do not need to
send one.

This keeps idle memory flat. Clients that reconnect or re-initialize repeatedly
do not accumulate sessions that wait for an idle timeout, and no background SSE
keep-alive ping runs while nothing is happening. Novion's tools do not depend on
session continuity, so a stateless client configuration works exactly like a
stateful one.

If a client insists on a session id, it is safe to ignore that requirement for
Novion: the endpoint accepts the next request without one.

## Quick start

1. Open **Settings → MCP**.
2. Choose a port and press **Save port** while the server is stopped.
3. Press **Start server**.
4. Optional: turn on **Require access token** if other apps on this computer
   should not access your notes. Novion creates the token when you enable it.
5. Press **Copy connection details**. With authentication enabled, the copied
   text includes the `Authorization` header; with it disabled, it contains only
   the endpoint.
6. Add the endpoint to an MCP client that supports Streamable HTTP. Add the
   `Authorization` header only when token authentication is enabled.

The default endpoint is:

```text
http://127.0.0.1:39261/mcp
```

When token authentication is enabled, send the token as a bearer credential:

```http
Authorization: Bearer <token shown in Novion>
```

Port rules:

- Allowed range: `1024–65535`.
- Default: `39261`.
- The port can only be changed while the server is stopped.

Token rules:

- Token authentication is **off by default**; requests without an
  `Authorization` header are accepted.
- Turning on **Require access token** creates a token when one does not exist
  yet and stores it in Novion's application config.
- The token remains stable between launches, so saved client configurations
  keep working.
- Turning authentication off keeps the token but stops checking it. Turning it
  back on reuses the same token.
- The toggle applies immediately, even while the server is running; stopping
  and restarting the server is not required.
- **Rotate token** is available only while the server is stopped. Existing
  clients immediately receive `401 Unauthorized` after a rotation.
- **Copy connection details** copies the endpoint and, only when authentication
  is enabled, the `Authorization` line.

## Client configuration

Client formats vary. The important part is the Streamable HTTP URL; the request
header is needed only when **Require access token** is enabled. A common JSON
shape with authentication enabled looks like this:

```json
{
  "mcpServers": {
    "novion": {
      "url": "http://127.0.0.1:39261/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Some clients use a different key such as `serverUrl`, require a transport field
such as `"type": "http"`, or ask for the URL and headers in separate UI fields.
Use the endpoint from Novion. If token authentication is enabled, add the
bearer header using that client's supported setting; otherwise omit the
`headers` object.

## Security model

- The listener only binds to `127.0.0.1`; it never listens on a LAN interface.
- Token authentication is off by default. In that mode, any process on this
  computer that can reach the loopback endpoint can read and edit notes through
  the server. Enable **Require access token** if the computer runs other apps
  you do not trust with your workspace.
- When token authentication is enabled, the bearer token is compared in
  constant time. A missing or incorrect token returns `401 Unauthorized`.
- If a request includes an `Origin` header, it must be a loopback origin using
  `http`, `https`, or `tauri`, with one of these hosts:
  - `localhost`
  - `tauri.localhost`
  - `127.0.0.1`
  - `[::1]`
  Other origins are rejected with `403 Forbidden`.
- Treat the token like any other local secret. Do not commit it, paste it into a
  public issue, or share it with another user.
- MCP settings apply to the local workspace. While connected to a remote
  workspace through **Settings → Sharing**, the MCP page is locked until you
  disconnect.

## Tool reference

All tools return JSON text content. Note that tool argument names use
snake_case, while returned object fields use camelCase.

| Tool | Arguments | Returns / behavior |
| --- | --- | --- |
| `list_notes` | `include_trash` (bool, default `false`), `parent_id` (optional folder id), `root_only` (bool, default `false`) | Note summaries with `id`, `title`, `parentId`, `path`, `updatedAt`, `revision`, `trashed`, `archived`, and `pinned`. |
| `list_folders` | `parent_id` (optional folder id) | Active, non-system folders with `id`, `name`, `parentId`, and `path`. |
| `create_folder` | `name`, `parent_id` (optional) | Creates a folder and returns its `folderId` and `path`. |
| `rename_folder` | `folder_id`, `name` | Renames a non-system folder. |
| `move_folder` | `folder_id`, `parent_id` (optional), `index` (optional) | Moves or reorders a folder. |
| `search_notes` | `query` (string) | Search hits with `id`, `title`, `snippet`, `titleMatch`, and `updatedAt`. |
| `get_note` | `note_id` | Note metadata plus `contentMarkdown` and a `revision` marker. |
| `create_note` | `title`, `content_markdown` (optional), `parent_id` (optional) | The new note's `id` and `revision`. |
| `update_note` | `note_id`, `expected_revision`, `title` (optional), `content_markdown` (optional) | The new `revision`. |
| `move_note` | `note_id`, `parent_id` (optional), `index` (optional) | `{ "moved": true }`. |
| `archive_note` | `note_id` | Moves the note to Completed. |
| `unarchive_note` | `note_id` | Restores an archived note to its previous folder. |
| `pin_note` / `unpin_note` | `note_id` | Pins or unpins a note in its folder. |
| `get_backlinks` | `note_id` | Notes that link to this note. |
| `delete_note` | `note_id` | `{ "trashed": true }`; moves the note to Trash. |
| `restore_note` | `note_id` | `{ "restored": true }`; restores from Trash when possible. |
| `sync_notion` | `force` (bool, default `false`) | One-way Novion → Notion mirror, identical to **Settings → Notion → Sync**. Returns the sync statistics. |

### `list_notes`

Lists notes in the active workspace. By default Trash is excluded.

- `parent_id` returns only direct children of that folder.
- `root_only: true` returns only notes at the workspace root. It is ignored
  when `parent_id` is supplied.
- `path` is the slash-separated folder path plus the note title.
- `updatedAt` is the latest known update time.
- `revision` is the value to pass to `update_note` after reading the note.

### `list_folders`

Lists folders that can be used as a `parent_id`. System folders such as Trash
and Completed are not returned, and folders inside Trash are excluded.

Use `parent_id` to list only direct child folders.

### `create_folder`

Creates a folder at the workspace root, or inside an existing folder when
`parent_id` is supplied.

- The parent must be a normal, active folder.
- System folders such as Trash and Completed cannot receive manual content.
- The response contains the new `folderId` and slash-separated `path`.

### `rename_folder`

Renames an existing folder by id.

- System folders cannot be renamed.
- Empty names receive the same default as the app UI.

### `move_folder`

Moves or reorders a folder.

- Omit `parent_id` to move it to the workspace root.
- `index` is a zero-based sibling position. Omit it to append.
- Moving a folder into itself or one of its descendants is rejected.
- System folders cannot be moved.

### `search_notes`

Searches note titles and bodies using Novion's search syntax. Trash is not
searched. See [Search syntax](#search-syntax) below.

### `get_note`

Returns:

```json
{
  "id": "d_...",
  "title": "Weekly plan",
  "createdAt": 1793774958391,
  "updatedAt": 1793774958391,
  "revision": 1793774958391,
  "contentMarkdown": "# Weekly plan\n\n..."
}
```

The `revision` value is opaque. Store it and pass it back to `update_note`; do
not calculate or guess a newer revision.

### `create_note`

Creates a note at the workspace root, or inside an existing folder when
`parent_id` is supplied.

- `title` is required.
- `content_markdown` is optional and defaults to an empty body.
- The folder id must come from `list_folders` (or another valid workspace
  folder id).

### `update_note`

Updates a note using its current revision.

- `expected_revision` is required.
- Supply `title`, `content_markdown`, or both. Supplying neither is an error.
- `content_markdown` replaces the **entire** body. It is not a patch or an
  append operation.
- If the note changed after `get_note`, the call is rejected and you must read
  the note again.
- A note in Trash cannot be updated. Run `restore_note` first.

### `move_note`

Moves a note to a folder or to the workspace root.

- Omit `parent_id` to move it to the root.
- `index` is a zero-based sibling position. Omit it to append.
- The target folder must already exist.

### `delete_note`

Moves a note to Novion's recoverable Trash. It does **not** permanently delete
the note.

### `restore_note`

Restores a trashed note, returning it to its previous folder when possible.

### `archive_note` and `unarchive_note`

Archive moves a note into Novion's Completed system folder. Unarchive returns
it to the folder it came from.

- Both tools are idempotent: repeating the same state returns success without
  another write.
- A note in Trash cannot be archived. Restore it first with `restore_note`.
- `unarchive_note` only handles archived notes. Use `restore_note` for Trash.

### `pin_note` and `unpin_note`

Pin a note to the top of its folder, or remove the pin. Notes in Trash cannot
be pinned. Repeating the current state is a no-op.

### `get_backlinks`

Returns notes that link to the requested note. Each result contains the source
note's `id`, `title`, and a short `context` excerpt around the first link.
Sources in Trash are excluded.

### `sync_notion`

Pushes the active workspace to Notion with the same one-way mirror as
**Settings → Notion → Sync**: folders and notes are created or updated, notes in
Trash are removed from Notion, and the page mapping is stored so the next run
stays incremental.

- Requires a saved Notion integration token and a chosen **Sync target** page.
  Otherwise the call fails with a clear message and nothing is pushed.
- `force: true` rewrites every mapped page — use it only after the Notion copy
  was rearranged or edited by hand. It is much slower than a normal push.
- Returns the sync statistics: `foldersCreated`, `foldersRestored`,
  `pagesCreated`, `pagesUpdated`, `pagesVerified`, `pagesRestored`,
  `pagesTrashed`, `imagesUploaded`, `imagesFailed`, `failures`, `lastSyncAt`,
  and `parentUrl`.
- Only one sync runs at a time. A second call while a run is in progress fails
  immediately; the Settings page shows the same progress while it runs.
- A large workspace can take several minutes and may exceed the client's request
  timeout. The run finishes on the server and the mapping is saved, but the
  client may stop waiting — give the call a generous timeout.
- Edits still pending in the Novion editor (the last second or two of typing)
  are not flushed by this call. Notes written through MCP are already on disk
  and are always included.

## Revision workflow

Use a read-modify-write cycle:

1. Call `get_note` and keep the returned `revision`.
2. Build the new Markdown body, or change the title.
3. Call `update_note` with `expected_revision` from step 1.
4. Keep the new `revision` if you plan another update.

If the revision is stale, the server returns an error instead of overwriting a
newer edit. Read the note again and repeat the change.

The same revision check protects updates from the Novion editor and from other
clients.

## Search syntax

`search_notes` accepts Novion's search query syntax:

- Plain terms search titles and bodies.
- `title:term` restricts a term to titles.
- `path:folder` restricts results to notes under a matching folder path.
- `updated:>7d`, `updated:<30d`, and `updated:7d` filter by update time.
- `updated:2025-01-01` filters by a specific date.
- `"quoted phrase"` searches for a phrase containing spaces.
- Filters and terms can be combined.

Examples:

```text
title:周报
path:项目 roadmap
updated:>7d meeting
"exact phrase"
```

An empty query returns the most recently updated notes, up to 24 results.

## Markdown and images

Note bodies use Markdown. Common Markdown structures round-trip through
Novion's converter, including:

- headings, paragraphs, and horizontal rules
- bullet, ordered, and task lists
- blockquotes, code blocks, and tables
- links and images
- inline and block math
- callouts, toggles, and wiki links

Images use workspace-relative asset paths, for example:

```markdown
![Diagram](assets/img_1a2b.png)
```

The MCP server does not provide an image upload tool. It can only reference
assets that already exist in the workspace. `get_note` returns Markdown that can
be passed directly back to `update_note`.

## What MCP cannot do

The MCP surface is intentionally limited:

- It cannot delete folders, permanently delete a note, or empty Trash.
- It does not expose version history, import/export, storage switching, or
  application updates.
- It cannot connect to Notion or choose the sync target page; do that in
  **Settings → Notion** first. After that, `sync_notion` runs the same push as
  the Sync button.
- It does not upload or manage assets.
- It does not provide MCP resources or prompts.
- It is not a LAN sharing service. Remote devices cannot connect to this MCP
  endpoint directly.

Use the Novion UI for those operations.

## Troubleshooting

- **`401 Unauthorized`:** token authentication is enabled and the token is
  missing, incorrect, or was rotated. Copy the current token from
  **Settings → MCP**, or turn **Require access token** off.
- **`403 Forbidden`:** the request came from a non-loopback `Origin`. Use a
  local client, or remove the invalid origin header.
- **Server will not start:** the port may already be in use. Stop the server,
  choose another port in the `1024–65535` range, and start again.
- **MCP settings are locked:** the app is connected to a remote workspace.
  Disconnect in **Settings → Sharing** first.
- **Update rejected as stale:** call `get_note` again and use its new
  `revision`.
- **Cannot update a note:** the note is in Trash. Call `restore_note` first.
- **Connection refused:** make sure Novion is running and the server has been
  started from **Settings → MCP**. The service does not auto-start.

## See also

- [Development](development.md) — local development and test commands.
- [LAN sharing](sharing.md) — sharing a workspace between computers.
