# Agent Instructions

Read `.ai/context.md` before changing code. It holds the file map, core rules, and gotchas.

## Verification default: no GUI

- Verify headlessly: `pnpm build`, `pnpm test`, and, when Rust changed,
  `cargo check --tests --manifest-path src-tauri/Cargo.toml` while iterating,
  then `cargo test --lib --manifest-path src-tauri/Cargo.toml` once at the end.
- Always pass `--lib` to `cargo test`. There is no `tests/` directory here, so
  plain `cargo test` compiles the whole 16k-line lib a second time (once as the
  `--test` harness, once as lib artifacts) and adds minutes to every run.
- Do NOT launch the app or drive the UI (`pnpm app:dev`, `pnpm app:build`,
  Playwright, tauri-driver, cua-driver, clicking/screenshots) unless the user
  explicitly asks for GUI or manual testing.
- If a change cannot be verified headlessly, say so and ask before opening the app.
