# AI Documentation Guide

`context.md` is the entry point: file map, core rules, gotchas, and the update
flow. Read it every session; read `docs/` only when the task is about that
subsystem.

For humans, start with `../README.md`.

## Maintenance

- New module / feature → add one row to the context file map.
- New gotcha → add one bullet under "Critical Gotchas".
- Changed command or verification rule → update the one line that points at
  `AGENTS.md`; do not duplicate its rules here.
- Keep it lean: trim stale sections when editing instead of appending.
