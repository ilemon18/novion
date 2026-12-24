# Development

Build, run and release Novion.

## Quick start

```bash
pnpm install
pnpm app:dev
```

Requirements: macOS 11+ / Windows 10+, Node.js 20+, pnpm, Rust 1.88+. macOS also needs the Xcode Command Line Tools; Windows needs WebView2 (the installer adds it).

## Local builds

Each platform builds its own artifacts — there is no cross-compile step, so a
Windows installer is built on Windows and a `.app` on macOS.

Release bundle (`app` + `dmg` on macOS, an NSIS installer on Windows):

```bash
pnpm app:release
```

Debug bundle for review (debug symbols kept, no signing, copied to `release/`):

| Host | Command | Output |
| --- | --- | --- |
| macOS | `pnpm app:build` | `release/Novion-debug.app` — run `open release/Novion-debug.app` |
| Windows | `pnpm app:build:win` | `release/Novion-debug-setup.exe` — double-click to install |

Both scripts end in `scripts/collect-app.mjs`, which copies the bundle out of
`src-tauri/target/debug/bundle/` (`macos/Novion.app` or `nsis/*-setup.exe`,
whichever this host produced) into `release/`, replacing the previous copy so a
stale build can never be handed out. Never run the artifact straight from
`src-tauri/target/`.

Windows notes:

- The installer is per-user (`installMode: currentUser` in
  `src-tauri/tauri.windows.conf.json`, SimpChinese + English) — no admin rights.
- `--bundles nsis` is passed on the command line to match the release workflow;
  `tauri.windows.conf.json` narrows `bundle.targets` to `nsis` as well, so both
  places agree. `pnpm app:build` is macOS-only (`app` is not a Windows bundle).
- `src-tauri/icons/icon.ico` must exist (it is listed in `bundle.icon`); without
  it the NSIS step fails after the whole Rust compile.
- A debug build needs no certificate. Only `pnpm app:release` looks at the
  `WINDOWS_CERTIFICATE` secrets, and an unsigned installer shows the SmartScreen
  prompt on first run.
- The first Windows build needs the MSVC Rust toolchain and WebView2 (both in the
  requirements above); NSIS itself is downloaded by tauri-cli.

## Releasing

Pushing a tag publishes a release, and the tag decides the version:

```bash
git tag v0.0.1
git push origin v0.0.1
```

GitHub Actions builds and publishes two artifacts:

| Platform | Artifact | Notes |
| --- | --- | --- |
| macOS | `novion-macos-0.0.1.dmg` | universal (Apple Silicon + Intel) |
| Windows | `novion-win-0.0.1.exe` | NSIS installer, per-user |

`scripts/set-version.mjs` writes the tag version into `package.json`, `tauri.conf.json`, `Cargo.toml` and `Cargo.lock` before the build, so the version shown in About is the release version.

Artifacts are **unsigned** by default: on macOS the first launch needs right-click -> Open, and Windows shows a SmartScreen prompt. To enable signing, add these repository secrets:

- macOS signing and notarization: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`
- Windows signing: `WINDOWS_CERTIFICATE` (base64 of the .pfx), `WINDOWS_CERTIFICATE_PASSWORD`

Missing secrets skip the corresponding step; a half-configured set fails immediately instead of halfway through the build.

If the certificate itself is unusable (not a readable `.p12`, wrong password, or no private key), the workflow validates it first: by default it falls back to an **unsigned** build, prints an `::error::`/`::warning::` explaining why, and keeps going. Set the repository variable `REQUIRE_SIGNING` to `true` if you would rather fail the run.

To export it: Keychain Access -> My Certificates -> Developer ID Application -> Export as `.p12`, then `base64 -i cert.p12 | pbcopy` into `APPLE_CERTIFICATE`.

## MCP development

The optional MCP server is implemented in `src-tauri/src/mcp.rs`; its settings
UI is `src/components/settings/McpSection.tsx`. It uses `rmcp` Streamable HTTP
with tools only, binds to `127.0.0.1`, and defaults to port `39261`. The port,
bearer token, and token-authentication flag are stored in the application config
as `mcpPort`, `mcpToken`, and `mcpRequireToken`.

The server never starts with the app. Token authentication is off by default.
`mcp_get_status` only reads state and does not create a token; enabling
authentication through `mcp_set_require_token` creates one on demand. The
`mcp_set_require_token` toggle applies immediately, even while the server is
running. `mcp_set_port` and `mcp_rotate_token` only work while the server is
stopped.

Run the MCP unit tests:

```bash
pnpm test:rust mcp::tests
```

Manual check: run `pnpm app:dev`, open **Settings → MCP**, and start the server.
Confirm that `initialize` and `tools/list` succeed without an `Authorization`
header. Turn on **Require access token** while the server is still running and
confirm that the same request now gets `401`; retry with the displayed token and
confirm it succeeds. Turn the toggle off again and confirm anonymous requests
work without restarting the server.

## LAN sharing development

The optional Sharing settings page starts a TLS server on the LAN, advertises it
over mDNS (`_novion._tcp.local.`), and lets a paired client run workspace
commands on the host. See [sharing.md](sharing.md).

Backend modules:

| Module | Responsibility |
| --- | --- |
| `src-tauri/src/remote/store.rs` | Sharing/client config, token hashes, local CA and server certificate |
| `src-tauri/src/remote/server.rs` | HTTPS routes and the RPC dispatch allowlist |
| `src-tauri/src/remote/client.rs` | Pairing, hello, pinned TLS client, RPC calls |
| `src-tauri/src/remote/discovery.rs` | mDNS advertising and scanning |
| `src-tauri/src/remote/asset_proxy.rs` | Loopback image proxy on the client |
| `src-tauri/src/remote/mod.rs` | Commands, session state, pairing lifecycle, server task |

Frontend state and UI are in `src/store/remote.ts` and
`src/components/settings/SharingSection.tsx`. In remote mode,
`src/lib/tauri.ts` routes workspace operations through `remote_call`; local-only
wrappers reject with `remote_unsupported`.

Defaults are port `39262` and protocol version `1`. Run the sharing unit tests:

```bash
pnpm test:rust remote::
```

Two-machine smoke test:

1. Start sharing on the host and connect with **Scan**.
2. Repeat with **Connect by address instead**.
3. Disconnect, reconnect from the saved entry, and check the latency badge.
4. Revoke the client on the host and confirm its next request is rejected.
5. While connected, confirm export, storage switching, Notion, and MCP settings
   are blocked.
6. Stop sharing and confirm the client loses access immediately.

macOS needs the Local Network usage description and Bonjour service declaration
in `src-tauri/Info.plist`; Windows asks for a private-network firewall exception
the first time sharing starts. Identity and config files live in the application
config directory (`sharing.json`, `remote.json`, and `remote-identity/`).

## Data safety

- `workspace.json` carries a monotonic `rev`; every tree write compares it with
  the file on disk and returns `workspace_conflict` instead of overwriting a
  newer tree. `workspace.json.bak` is the previous good tree and is used when
  the main file cannot be parsed.
- Document saves carry `(mtime, len)` stamps. A missing file with a nonzero base
  is `doc_deleted` (it is not recreated); a changed stamp is `doc_conflict`.
  `docs/<id>.json.bak` is the previous good body and `doc_corrupt` opens the
  recovery panel instead of an empty editor.
- Images and attachments removed from a note move to
  `assets/.trash/<timestamp>/` for seven days. Reference scanning includes
  `docs/` and `history/`, so restoring a version can bring its files back. A
  full workspace backup includes `history/` and skips `assets/.trash/`.
- If iCloud is selected but unavailable, the app fails closed with
  `storage_unavailable`; **Use local storage** is an explicit, separate choice.

## Tests

Run `pnpm verify` before tagging a release. It runs the translation check,
frontend tests, production frontend build and Rust library tests in sequence.
The release workflow runs the shared frontend suite once on Windows and
requires both desktop builds to succeed before publishing. Rust tests run locally.

For quicker iteration, run just the relevant check. The Rust scripts cap Cargo
at four concurrent build jobs. The first test run rebuilds dependencies with
optimisation disabled. Debug bundles and release builds keep their own profiles.

```bash
pnpm test          # Vitest, e.g. pnpm test src/lib/save-scheduler.test.ts
pnpm build         # TypeScript type-check + Vite production build
pnpm check:i18n    # every t() string has a translation row
pnpm check:rust    # check test code without linking
pnpm test:rust     # library tests, e.g. pnpm test:rust docs::tests

# Additional formatting and lint checks
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
```

## Tech stack

React 18 · TypeScript · Vite · Tauri v2 · Rust · TipTap / ProseMirror · Tailwind CSS v4 · Zustand
