# tzs-ponytail

Lazy senior dev mode: the smallest change that fully solves the task, and a
reply a busy human understands in one read. One option, `level`:

- `full` (the default): the ponytail rules reach the turn as one block. Every
  change is judged for the parts it must reach, code that already exists here
  wins over new code, and a shortcut with a known limit says so in a
  `shortcut:` comment.
- `off`: the block is empty. The four commands stay registered, so
  `/ponytail full` turns the rules back on in the same session.

The block is filled through the named static-prompt slot
`tzs-ponytail:rules` when the host exposes a prompt port: the slot stays
registered for the whole session and only its text follows the level, so a
level change never reorders the system prompt or disturbs the cached prefix.
Dynamic facts (`cwd`, process endpoints) stay in the runtime context slots and
are never written into the slot.

The level is kept in the session's own store key, `tzs.session.<id>`, never in
a flag file. A session learns its level when it asks for one, so a superagent
worker starts at `full` instead of inheriting a parent's `off`. An
`agent.spawn` hook enforces the same rule from the other side: a superagent
worker or a read-only reviewer is never handed a level, and a writable
subagent is handed one only when the caller put it in the spawn payload.

The rules are read from `presets/skills/ponytail/skills/ponytail/SKILL.md`
when a checkout has the file. Missing, empty or over 4096 UTF-8 bytes, the
copy inside `hooks/rules.ts` is used instead: a session always starts with a
working rule set.

## The `shortcut:` ledger

A `tools.post-execute` hook rescans the files a turn actually wrote (only
paths the workspace guard accepts as inside the project) and replaces that
file's rows in a per-project ledger stored under `tzs.project.<canonicalRoot>`.
Rows are `{ relPath, line, text }` with forward-slash relative paths, sorted by
`relPath`, then `line`, then `text`, deduplicated, and capped at 500 with a
`truncated` flag. `/ponytail-debt` reads the ledger without touching the disk;
when a project has no ledger yet it falls back to a `git grep` scan.

## Commands

- `/ponytail off` and `/ponytail full` set this session's level. Any other
  argument is refused with `invalid-params`: the upstream `lite` and `ultra`
  tiers were not ported, and accepting them would promise rules that do not
  exist.
- `/ponytail-review` loads the review skill: correct, safe, holds under load,
  tested, fast, lean, in that order.
- `/ponytail-audit` loads the repo audit skill.
- `/ponytail-debt` scans the repo for `shortcut:` comments (and older
  `ponytail:` ones) and answers with the ledger, flagging any marker that
  names no upgrade path as `no-trigger`.

## Skills

`presets/skills/ponytail/` carries the four skills and the upstream MIT
license. They are plain `SKILL.md` files, so a preset can adopt them without
the plugin, and the plugin works without the preset.
