# Targeted acceptance: S9, S10, S11, S12, S16, S18, S29, S33 and S34

## Scope and revisions

- Baseline: `9de635886b5b9a5b2389e2362f47299d337fb456`.
- Final product source: `c84b4c19bedd8a2a8843e8edd412b254297cc1f3`. [Source CI](https://github.com/InfoScout-X/Tzs/actions/runs/47296197477) passed on Windows and Ubuntu.
- [Unsigned Windows x64 NSIS build and installed smoke](https://github.com/InfoScout-X/Tzs/actions/runs/47300148824): 10/10 fresh installs exited 0 (11.14 to 17.52 s); Host health and preset catalog returned HTTP 200; composer became editable, and both mode switches plus live Host state passed. The launch probe reported 4,653 ms on the hosted VM; this run included the mode checks and is not a cold-start-only benchmark. Installer 254,804,145 bytes, Authenticode NotSigned, verified SHA-256 `2404F5A6FBD9C748AA3D3401C3321EB8056D66ED13C875716FC043E020B08854`. [First run](https://github.com/InfoScout-X/Tzs/actions/runs/47298657019) installed 10/10 but the probe read the Host connection too early; the unchanged product passed when the probe waited for its connection.
- Single screen and no Windows installer Authenticode are in scope. Application-update signature verification was not waived. Checks used isolated profiles, workspaces and state. The user's desktop install was not replaced. Product observations from older candidates are identified below rather than attributed to the final installer.

## Slice-by-slice evidence

| Slice | Evidence | Remaining coverage |
| --- | --- | --- |
| S9 | Strict opt-in regression against packaged Host on `9de6358`: both actual OFM and Bili external artifacts loaded and exercised their initial state and lifecycle; 18/18 with S16 cases, no skips, exit 0. Default CI covers three synthetic cases and reports the two absent external-artifact cases as skipped. | No external account sign-in. |
| S10 | Native smoke on packaged `8c3f818`: 3/3, exit 0. Slash help displayed in an empty conversation with no model call; workspace file selection sent both filename and text to the fixture model; PNG plus text streamed and the reply rendered. Host-level tests separately cover approval, ask-user, SSE and title. | The remaining Golden I renderer substeps were not all replayed on the final pack. |
| S11 | Native permission check on `9de6358`: the change persisted across restart, existing sessions kept their preset, new sessions inherited the new default. On `298232f` a fixture Direct Chat stream continued while opening SuperAgent, which accepted an independent ticket; returning restored the same chat, one fixture model request, exit 0. | No paid provider or Worker ticket completion in that run. |
| S12 | Fresh Windows installation and GUI smoke below. On portable `298232f`, three new profiles were editable at 1,876 / 1,825 / 1,848 ms, loading 4,889,277 decoded JavaScript bytes across six resources. | New profile is not a cold OS cache; repeated in-place upgrades were not run. |
| S16 | Fixture/catalog and explicitly supplied real WorkBuddy bundle/catalog each passed 13/13, no skips, exit 0. Packaged `9de6358` activated the plugin in Host and displayed the conversation badge in an empty isolated account. | No authenticated credit/balance recheck. Historical signed-in badge evidence is separately recorded in the S16 report. |
| S18 | Packaged `9de6358` Host persisted a compaction checkpoint, kept three synthetic facts, and reused the summary after full Host restart. Fixture estimates: 6,388 before, 304 after, 349 after restart; one summary call, exit 0. | Fixture-metered rather than provider-tokenizer counts; installed Worker was not retested. |
| S29 | Packaged `9de6358`: search through more than 250 entries, pin/diff, 99-to-1 consolidation, one-click restoration of 102 active rows, workspace isolation and restart persistence. 1/1, exit 0. | None in this tested scenario. |
| S33 | Single-screen physical Esc on `a7b57c2` (NSIS SHA-256 `F7D071AE58F8125E986F1EDA630150CDD11B966EE57A25C1C3AD83B7879FCC66`): one physical round, independent Host, three stop receipts, conservative stop bound 30.800 ms, two queued actions not dispatched and no marker effects. Earlier evidence covers UIA and password-box rejection. | No mixed-DPI multi-screen test (out of scope); no separate Shell callback timestamp or physical replay on final package. |
| S34 | Packaged `9de6358` SQLite/Host: 54,651,052 effective bytes, 1,000 ordered entries, 32,757-byte index, largest page 92,632 B, traversal 279.9 ms. Native client visited 1,000 messages and released 999 offscreen entries, switched maps and forked; browsing sent no model requests. Controlled local-model A/B: 1,734 cold inputs / 0 cached; 1,735 resumed inputs / 1,729 hits / 6 recomputed on both branches. Separate final archive gate below. | SQLite/renderer and Zstd measurements are distinct tests; the renderer/KV evidence is from the earlier package. |

## S34 archive gate on final product source

The exact same 6,795-byte compressed fixture decodes to 52,428,800 bytes. Each platform checked all seven pages, cursor continuity and the 461,469-byte maximum response.

| Platform | Index | Peak RSS increase | Result |
| --- | ---: | ---: | --- |
| [Windows](https://github.com/InfoScout-X/Tzs/actions/runs/47296197477/job/144916254834) | 222.7 ms | 21,049,344 B | Pass, exit 0 |
| [Ubuntu](https://github.com/InfoScout-X/Tzs/actions/runs/47296197477/job/144916254557) | 185.6 ms | 32,272,384 B | Pass, exit 0 |

Gates unchanged: index under 500 ms, added RSS under 40 MiB, response at most 512 KiB. This supersedes the Windows archive performance failures on older revisions.

## Reproduction boundaries

- The optional real plugin runs explicitly supply `TZS_S9_OFM_PLUGIN_DIR`, `TZS_S9_BILI_PLUGIN_DIR`, `TZS_S9_REQUIRE_REAL_PLUGINS=1` and `TZS_WORKBUDDY_CLIENT_BUNDLE` as appropriate. They are not required in default CI. No plugin binaries, test profiles, credentials or screenshots are committed.
- Packaged probes can set `TZS_QA_PACKAGED_HOST_ENTRY` and use an explicitly selected extracted executable. Without those overrides, the tests exercise the repository defaults.

## Follow-up acceptance on the exact Windows package

The launch/upgrade, native Direct Chat, and physical-Esc observations below use the c84b4c1 product package verified above. The subsequent PR head contains documentation only; it is not a different product binary.

- **S12, manual in-place NSIS (pass).** [Windows run](https://github.com/InfoScout-X/Tzs/actions/runs/47304234204) and [raw evidence](https://github.com/InfoScout-X/Tzs/actions/runs/47304234204/artifacts/15826295644): 5/5 baseline `9de6358` to final `c84b4c1` replacements into the same destination and profile; all installer and app-close exit codes 0. Upgrade 8.592–9.024 s; upgraded composer editable after 1.963–2.194 s. Mode, preset, theme, locale, workspace, fixture file SHA-256, and session ID/title/owner/preset were preserved. Upgraded runtime digest matched a clean final install. Both package files advertise 0.2.0; this is not a cross-version schema migration or signed automatic update test.
- **S10 / S11, repeated exact-package cases (pass).** Native slash help, workspace file reference with body in the fixture request, and PNG plus text with a rendered reply each exited 0. The Direct Chat stream remained live during the SuperAgent switch, a separate ticket was accepted, and the same chat returned to idle (one Direct model request, exit 0). This is a local fixture, not a paid provider request.
- **S33, physical single-screen Esc (pass in one valid round).** Real user action on the isolated window, independent Host process, 3 stop receipts within 32.56 ms of the conservative last-key-up bound; final visible input within 36.14 ms, neither queued marker typed, program exit 0. A preceding round stopped before typing and lacked a physical-key time pair; it is excluded from latency pass counts. Shell callback is not separately instrumented.
- **S18, installed Worker context overflow (fail).** Packaged Worker ran a fixture read-only tool, received a controlled fixture HTTP 400 prompt-too-long response, then failed to the person queue. Two Worker usage rows, no summary request, no Worker compaction/checkpoint and no Direct rows; probe exited 1. Host mounts the basic compaction engine with automatic listeners off for Worker; the existing request-error overflow handler is gated by them. Restart reuse and savings cannot be credited for Worker without a checkpoint.
- **S16, authenticated WorkBuddy credits (blocked).** Real WorkBuddy plugin and composer badge loaded in a new isolated profile. Clicking the badge settings opened the plugin manager, which displayed a refresh error and no sign-in control. No account was connected and no balances were collected; accurate display of real credits is not reverified.
- **S10, Golden I desktop gating (fail).** Exact packaged renderer never displayed a decision button despite the Host reporting a pending approval and the native tool row being expanded. A second approval also lacked a decision control; after the harness explicitly resolved both via the authenticated test API, the Host exposed one structured question but the desktop offered no answer UI. Probe exit 1. Separately, after an explicit test API answer, the native renderer did pass visibly partial text, final text, and a visible automatic first-prompt title; live SSE contained approval/question events, text deltas, title update and finish. Test API actions are not UI passes.
- **S34, exact package Host/renderer and local-model KV (pass).** 54,651,052 effective SQLite bytes and 1,000 ordered records; index 32,757 B, largest page 92,632 B, traversal 431.1 ms. Renderer visited 1,000 messages, released 999 offscreen, switched the branch map and forked. Controlled local model both arms: warm 1,736 input / 0 cached, then 1,737 input / 1,731 cached / 6 recomputed; 0 model requests during browsing. Selected Vitest case 1/1, exit 0, three unrelated cases outside the name filter. This is separate from the 50 MiB Zstd CI gate.

**Acceptance decision:** This remains a test candidate, not an all-items pass. Native S10 approval/questions, WorkBuddy sign-in/credits and installed Worker overflow recovery remain unresolved. Multi-display and installer signing are explicitly outside this follow-up scope.
