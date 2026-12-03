Fixes the two blockers S12 recorded in #32.

## 1. Empty profile had no composer

`workspace/initializeDefault` reached the Host as `gateway/internal`, so
`packages/client/ui-workspace` took its `defaultWorkspaceFailed` branch and the
composer never rendered.

The Desktop Host mounted the `workspace` namespace with `create` and `follow`
only. `DirectChatService.initializeRpcDefaultWorkspace` now answers the verb:
it resolves the platform Documents directory, creates
`<documents>/deepseek-harness/default-workspace`, and registers it through the
same `registerRpcWorkspace` path the RPC mount already used, so the
`WorkspaceGuard` realpath check and the run-store identity still apply.

- An existing Workspace or Session returns `undefined` - the rule
  `packages/platform/workspace` already encodes - so a second launch restores
  the first-use directory through `workspace.follow` instead of creating a
  second one.
- Concurrent calls share one in-flight promise.
- `--documents-dir` lets an embedding shell pass `app.getPath('documents')`;
  without it the Host asks the platform itself.

Regression: `apps/desktop-host/tests/desktop-host.e2e.spec.ts` gains
`creates the first-use Workspace from an empty profile and never duplicates
it` - 401 on a bad credential, empty list, creates
`<documents-dir>/deepseek-harness/default-workspace`, three concurrent calls
leave exactly one Workspace, and a restart still reports exactly one.

## 2. First-screen JavaScript was 12.67 MB

| stage | dedup decoded JS before first keystroke |
| --- | --- |
| before | 13,249,422 B |
| + client bundle minify | 8,633,384 B |
| + deferred entry tier | **5,173,742 B** |

Cold starts, three runs (`work-s12-fix-evidence/waterfall-cold-*.json`):
handshake 1521 / 1541 / 1675 ms, composer 2737 / 2820 / 2781 ms, JS
5,236,032 / 5,173,742 / 5,042,835 B.

Three changes got there:

- **`/plugins` was answering 500.** `PluginWebServerService` - the shim the
  plugin tree receives as `webServer` - only knew Node handlers, but
  `@tzs/client-modules` registers `/plugins` as a Fetch `resource`. The matched
  route had no `handler`, so every combo request returned
  `route.handler is not a function` and the boot graph never loaded. The route
  type now carries `handler` as optional and `handleHttp` declines a route it
  cannot serve, so the Desktop Web frontend answers instead.
- **Client bundles were unminified.** `minify` is on for the client config; the
  PRE-05 runtime inliner now locates the factory body by shape rather than by
  literal banner text, so it survives the mangled parameter name.
- **Most plugin rows do not belong on the first screen.** A row is eager only
  when it is boot-critical or declares `immediately`, plus the closure of
  `inject`/`external` those rows need. Everything else keeps its graph entry and
  single-resource combo URL but joins no initial-load batch;
  `parseBootManifest` records that as `deferred` instead of rejecting the row.
  `ClientEntries.start()` skips deferred rows and `reconcile()` leaves them
  alone until `releaseDeferred()`, which the Web entry triggers on the first
  pointer, key or focus event, or when the browser goes idle.

The self-contained `AppShell` is imported lazily as well: a page driven by a
Host boot graph renders the bundle's own seat, so the shell and every view it
owns do not belong in front of the first keystroke.

Surfaces are still reachable after release: `entries` goes 30 → 77, the plugin
surface renders, and Settings opens from the shell.

## Verification

- `build --scope typecheck` PASS (5 gates), `build --scope artifacts` PASS
  (4 gates)
- `packages/client packages/platform/compat packages/api/workspace-controller`:
  374 passed | 3 skipped
- `apps/desktop-host/tests/desktop-host.e2e.spec.ts`: 9 passed
- oxlint: 0 warnings, 0 errors
- New: `packages/client/modules/tests/s12-first-screen-deferral.client.spec.ts`
  (eager closure, deferred manifest, release idempotence)

## Not done here

Installer packaging, version configuration and the final DoD belong to S22.
The clean-Windows silent install against a build of these commits still has to
run; this PR hands S22 the SHA to package from.
