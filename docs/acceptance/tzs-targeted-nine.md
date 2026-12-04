# Targeted acceptance: S9, S10, S11, S12, S16, S18, S29, S33 and S34

## Test boundary

The candidate for installed-product and portable-product observations below is source
`9de635886b5b9a5b2389e2362f47299d337fb456`. Windows NSIS SHA-256:
`F46BF17914F828E9B73AD843B641B147147B9E491995A490DBF113E714848371` (254,792,343 bytes).
The portable Windows executable was extracted from that installer. Its SHA-256 is
`2529B494F4123F152BCE346051F7BD855EF95006424A561953CF17C49A3D1BA8`.
Build and install evidence: [package workflow](https://github.com/InfoScout-X/Tzs/actions/runs/47281327250).
Profiles, workspaces and state used for these checks were isolated. This is a single-screen,
unsigned Windows acceptance; it does not waive application-update signature verification.
The product probes of the old candidate do not prove that a subsequent source fix is in a rebuilt candidate.

## Slice-by-slice evidence

| Slice | Observed result | Remaining evidence |
| --- | --- | --- |
| S9 | Used both actual external build artifacts through the packaged Host and exercised host/client loading, initial state and lifecycle in the dedicated regression. Strict plugin fixtures plus S16 fixture/catalog: 18 passed, no skips, exit 0. Ordinary CI uses three synthetic cases and reports the two artifact cases as skipped, not passed. | Did not sign into an external service. |
| S10 | In the packaged desktop, an explicit loopback fixture session accepted typing and sent one streaming request with the expected marker. The response rendered in the conversation and the desktop exited 0. A separate fresh-profile run with an empty account pool correctly showed an error. The Host golden sample additionally covers upload, mention, slash help, approval, ask-user, SSE and title. | A real desktop image rendered in the composer but the send button stayed disabled. The packaged raw upload returned HTTP 401 without auth and HTTP 200 with it. The modular app now wires the same-origin authenticated upload carrier; scoped transport regression 8/8. Rebuild and run the native image send, then finish the remaining Golden I UI steps. |
| S11 | On the packaged desktop, workspace-write → full-access persisted across restart; the old session retained workspace-write and the next session inherited full-access. Two normal exits. The production modular renderer did not display the original dual-mode switch. The new modular seat passed the focused source regression (1/1), scoped lint and diff checks. | Rebuild the switch fix, then verify both modes in the new packaged renderer while an independent background ticket is still active. |
| S12 | Ten fresh unsigned installer runs succeeded in the hosted Windows job. On the same test workstation, three fresh portable profiles reached editable input in 1,841 / 1,831 / 1,872 ms; each loaded 4,884,950 decoded JS bytes before that point (five resources). Single-screen settings usable at 800 × 696 CSS px in a 1,282 × 816 viewport. | Fresh profile does not imply a cold OS cache; this is not ten consecutive upgrade installs with per-run GUI assertions. |
| S16 | Repository fixture/catalog and explicitly supplied real client bundle/catalog each passed (13/13, no skips, exit 0). Native packaged startup reached active Host plugin state and rendered its registered conversation badge with an empty isolated profile. | No authenticated native badge/credit observation in this isolated run. The signed-in badge on the earlier candidate is recorded separately in the S16 live-plugin report. |
| S18 | Packaged Host `/compact` produced one checkpoint and retained all three synthetic facts. A matched follow-up request dropped from 6,388 to 304 fixture-metered tokens (−95.24%, exit 0); after a full Host restart it remained at 349. Exactly one summary call across both Host processes. | This is the external request byte-based fixture meter, not a provider tokenizer. Full installed Worker revalidation is separate. |
| S29 | Packaged desktop exercised search across a paginated set of more than 250 entries, pin/diff, 99-to-1 consolidation, one-click restoration of 102 active rows, other-workspace isolation and restart persistence. 1/1 passed, exit 0. | None for the tested single-screen flow. |
| S33 | Earlier candidate has real native UIA, password-box rejection and physical Esc observations. | New artifact physical Esc → independent Host queue still requires an operator; no software key injection substitutes for this. |
| S34 | Packaged SQLite/Host case: 54,651,052 effective bytes, 1,000 ordered records, 32,757-byte index, max 92,632-byte page, 279.9 ms Host traversal. Native GUI visited 1,000 messages, released 999 offscreen, switched map and forked, with no model calls during browsing. Controlled local model A/B had 1,734 cold input / 0 hits and 1,735 resumed input / 1,729 cache hits / 6 recomputed on both branches. Selected case 1/1 passed, exit 0. | Separate Zstd archive test failed on Windows at peak RSS 47,251,456 bytes versus the 41,943,040-byte limit; with the index-stream buffer change, Windows local tests were 16/16 (exit 0); 6,795 B compressed, 52,428,800 B decoded, 244.6 ms, RSS +27,664,384 B and max response 461,469 B. Hosted recheck pending. |

## Reproduction and scope of CI

- [CI on QA revision 6b445e2](https://github.com/InfoScout-X/Tzs/actions/runs/47285271739):
  Ubuntu succeeded. Windows exited 1 in the archive-performance project; the test measured
  peak RSS above the unchanged M22 gate.
- Fixture inputs use `TZS_S9_OFM_PLUGIN_DIR`, `TZS_S9_BILI_PLUGIN_DIR`,
  `TZS_S9_REQUIRE_REAL_PLUGINS=1` and `TZS_WORKBUDDY_CLIENT_BUNDLE` only for the
  opt-in actual-artifact runs. Real artifacts are not committed or needed by default.
- Packaged probes use `TZS_QA_PACKAGED_HOST_ENTRY` and explicitly point the GUI probe to
  the extracted executable. Absent an override, the tests still exercise the repository's
  default paths.
- Local raw logs: `s9-s16-live.log`, `s16-real-bundle.log`, `s10-native-fixture.log`, `s11-packaged-permission.log`,
  `s12-cold-launch.json`, `s18-packaged-restart.log`, `s16-native-slot.log`,
  `s10-native-attachment-validated.log`, `s10-packaged-raw-upload.log`, `s29-packaged-retry.log`,
  `s34-packaged-kv.log`. Test accounts, third-party artifacts, local profiles and diagnostic
  screenshots are deliberately not committed.
