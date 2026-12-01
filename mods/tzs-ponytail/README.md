# tzs-ponytail

Lazy senior dev mode: the smallest change that fully solves the task, and a
reply a busy human understands in one read. One option, `level`:

- `full` (the default): a `prompt.context` hook adds the ponytail rules to the
  turn as one block. Every change is judged for the parts it must reach,
  code that already exists here wins over new code, and a shortcut with a
  known limit says so in a `shortcut:` comment.
- `off`: the block is not added. The four commands stay registered, so
  `/ponytail full` turns the rules back on in the same session.

The level is kept in the session's own store key, `tzs.session.<id>`, never in
a flag file. A session learns its level when it asks for one, so a superagent
worker starts at `full` instead of inheriting a parent's `off`.

The rules are read from `presets/skills/ponytail/skills/ponytail/SKILL.md`
when a checkout has the file. Missing, empty or over 4096 UTF-8 bytes, the
copy inside `hooks/rules.ts` is used instead: a session always starts with a
working rule set.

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
