---
name: agent-drive-memory
description: Use Agent Drive shared memory. Use before work that may depend on past decisions, preferences, earlier sessions or other devices, when the user says "remember", "last time", "what did we decide", or when a durable decision, preference or lesson comes up that should be saved.
---

# Agent Drive memory

Agent Drive is long-term memory shared across every device and agent (Claude Code, Codex and others). Prompts, tool use and session summaries are captured automatically. A brief is injected at session start, and memories linked to a file are shown before it is opened.

## Recall
- `memory_search` first. It returns a compact index (id, title, kind, token cost). Filter with `project`, `type` or `kind`.
- `memory_get {ids}` for full text of only the ids you need.
- `memory_sessions` for recent session summaries, `memory_timeline` to replay one session.

## Save
- `memory_save` for durable knowledge only: decisions and why, preferences and corrections, lessons, important facts. One idea per memory, self-contained, with `project` set for project-specific items.
- Wrap anything that must never be stored in `<private>...</private>`.
- Never save passwords, keys or tokens (they are refused).

## Correct
- `memory_update` to fix an outdated memory instead of saving a duplicate.
- `memory_archive` to hide a wrong one (restore anytime). Nothing is ever deleted.

## Setup
If the brief says memory is stored on this device only, suggest `/agent-drive:setup` to sync it through a cloud folder.
