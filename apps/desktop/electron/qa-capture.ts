/**
 * Capture-run probes for the Shell.
 *
 * Every acceptance criterion this file touches (M1 keyboard forwarding, M10's seven
 * Client services, sample B's external plugin) can only be observed from inside a real
 * BrowserWindow. Keeping the instrumentation here leaves `main.ts` as the production
 * Shell: nothing in this module runs unless `TZS_QA_CAPTURE_DIR` names a directory.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow, Input } from 'electron'
import type { HostConnection } from '../src/windows.ts'

/** A plugin registration the capture run performed before the page loaded. */
export interface QaPluginSummary {
  readonly id?: string
  readonly version?: string
  readonly state?: string
  readonly generation?: string
  readonly error?: unknown
}

/** Provider and model ids as the Host listed them at one moment. */
export interface QaCatalog {
  readonly providers: readonly string[]
  readonly models: readonly string[]
}

/** What the capture run installed, and the catalog as it stood before it did. */
export interface QaExternalSetup {
  readonly plugin: QaPluginSummary
  readonly baseline: QaCatalog
}

/** One input Electron delivered to `before-input-event`. */
export interface QaKeyEvent {
  readonly type: string
  readonly code: string
  readonly control: boolean
}

/** The capture directory, or `undefined` for a normal launch. */
export function qaCaptureDir(): string | undefined {
  const dir = process.env['TZS_QA_CAPTURE_DIR']?.trim()
  return dir !== undefined && dir.length > 0 ? dir : undefined
}

/** The external artifact a capture run should install, or `undefined`. */
function qaPluginDir(): string | undefined {
  const dir = process.env['TZS_QA_PLUGIN_DIR']?.trim()
  return dir !== undefined && dir.length > 0 ? dir : undefined
}

/**
 * Install the fixed external artifact before the Renderer boots.
 *
 * Sample B needs the Client to mount the bundle, and the Client reads the Host's
 * plugin list exactly once, at boot — registering afterwards leaves the plugin at
 * `client_mounting` forever. The baseline is sampled first so the report can say
 * which catalog entries the plugin contributed rather than assuming it added any.
 */
export async function registerQaExternalPlugin(connection: HostConnection): Promise<QaExternalSetup | undefined> {
  const dir = qaPluginDir()
  if (dir === undefined) return undefined
  const call = async (path: string): Promise<unknown> => {
    const res = await fetch(`${connection.origin}${path}`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
    })
    return res.json()
  }
  const snapshot = async (): Promise<QaCatalog> => {
    const [providers, models] = await Promise.all([
      call('/api/v1/llm/providers') as Promise<{ items?: Array<{ id: string }> }>,
      call('/api/v1/llm/models?includeHidden=true') as Promise<{ items?: Array<{ provider: string; id: string }> }>,
    ])
    return {
      providers: (providers.items ?? []).map((item) => item.id),
      models: (models.items ?? []).map((item) => `${item.provider}/${item.id}`),
    }
  }
  try {
    const baseline = await snapshot()
    const res = await fetch(`${connection.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: dir }),
    })
    const plugin = (await res.json()) as QaPluginSummary
    // Give `llm/adapters-updated` room to land before anything samples the catalog.
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_500))
    return { plugin, baseline }
  } catch (error) {
    // A capture run must still produce a report when the artifact itself is broken.
    return {
      plugin: { error: error instanceof Error ? error.message : String(error) },
      baseline: { providers: [], models: [] },
    }
  }
}

/**
 * Build the recorder the Shell calls from `before-input-event`.
 *
 * Only a capture run (`TZS_QA_CAPTURE_DIR`) pays for this: a normal launch gets a
 * no-op, so the forwarding path stays free of file IO and bookkeeping.
 */
export function qaKeyRecorder(
  keyEvents: QaKeyEvent[],
  windowId: number,
  recordingWindows: ReadonlySet<number>,
): (input: Input, verdict: string) => void {
  const dir = qaCaptureDir()
  if (dir === undefined) return () => {}
  return (input, verdict) => {
    keyEvents.push({ type: input.type, code: input.code, control: input.control })
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'qa-keys.log'),
      `${new Date().toISOString()} ${input.type} code=${String(input.code)} ctrl=${String(input.control)} recording=${String(recordingWindows.has(windowId))} -> ${verdict}\n`,
      { flag: 'a' },
    )
  }
}

/** Everything the report needs from the Shell side. */
export interface QaCaptureOptions {
  readonly window: BrowserWindow
  readonly captureDir: string
  readonly connection: HostConnection
  /** Filled by the `before-input-event` handler as Electron delivers keys. */
  readonly keyEvents: readonly QaKeyEvent[]
  readonly keybindingsPath: string
  readonly external: QaExternalSetup | undefined
}

/**
 * Attach the capture probes and write `qa-report.json` once they finish.
 *
 * `onDone` runs after the report lands so the caller can quit the app.
 */
export function attachQaCapture(options: QaCaptureOptions, onDone: () => void): void {
  const { window, captureDir, connection, keyEvents, keybindingsPath, external: setup } = options
  mkdirSync(captureDir, { recursive: true })
  const consoleErrors: string[] = []
  const consoleMessages: string[] = []
  const qaStep = (step: string): void => {
    writeFileSync(join(captureDir, 'qa-steps.log'), `${new Date().toISOString()} ${step}\n`, { flag: 'a' })
  }
  const probe = <T>(script: string): Promise<T> => Promise.race([
    window.webContents.executeJavaScript(script) as Promise<T>,
    new Promise<T>((_resolve, reject) => { setTimeout(() => { reject(new Error('probe timeout')) }, 8_000) }),
  ])

  window.webContents.on('console-message', (event) => {
    const { level, message } = event
    consoleMessages.push(message)
    // `QA-` lines are the Renderer's own view of a bridge call. They go straight to
    // disk so a probe never has to pump a value back through the main process.
    if (message.startsWith('QA-')) {
      writeFileSync(join(captureDir, 'qa-console.log'), `${message}\n`, { flag: 'a' })
    }
    if (level === 'warning' || level === 'error') consoleErrors.push(message)
  })
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    consoleErrors.push(`did-fail-load(${String(errorCode)}): ${errorDescription}`)
  })

  window.webContents.once('did-finish-load', () => {
    void (async () => {
      try {
        await new Promise((resolveWait) => setTimeout(resolveWait, 2_000))
        writeFileSync(join(captureDir, 'main-window.png'), (await window.webContents.capturePage()).toPNG())

        const domSnap = (await window.webContents.executeJavaScript(`(() => {
          const title = document.title;
          const bodyLen = (document.body.innerText || '').trim().length;
          const btns = [...document.querySelectorAll('button')];
          const settingsBtn = btns.find(b => /设置|Settings/i.test(b.innerText || ''));
          if (settingsBtn) settingsBtn.click();
          return { title, bodyLen, settingsClicked: Boolean(settingsBtn) };
        })()`)) as { title: string; bodyLen: number; settingsClicked: boolean }

        await new Promise((resolveWait) => setTimeout(resolveWait, 600))
        writeFileSync(join(captureDir, 'settings-modal.png'), (await window.webContents.capturePage()).toPNG())

        const bridge = await probeBridge(probe, qaStep)
        const forwarded = await probeForwarding(probe, window, consoleMessages, keyEvents, qaStep)
        writeFileSync(join(captureDir, 'qa-bridge.json'), JSON.stringify({ bridge, forwarded }, null, 2), 'utf8')
        qaStep('report:bridge-written')

        const services = await probeServices(probe, qaStep)
        const shortcuts = await probeShortcuts(probe, consoleMessages, keybindingsPath, qaStep)
        const capturePage = async (name: string): Promise<void> => {
          writeFileSync(join(captureDir, name), (await window.webContents.capturePage()).toPNG())
        }
        const badge = await probeBadge(probe, consoleMessages, capturePage, qaStep)
        const external = await probeExternal(connection, setup, qaStep)
        const late = await probeLateRegistration(connection, qaStep)
        const ofm = await probeOfmBadge(probe, late, capturePage, qaStep)
        const lifecycle = await probeLifecycleAndTimeout(connection, setup, probe, captureDir, qaStep)
        const [health, skills, mcp, prefs] = await Promise.all([
          apiProbe(connection, '/api/v1/health'),
          apiProbe(connection, '/api/v1/skills'),
          apiProbe(connection, '/api/v1/mcp'),
          apiProbe(connection, '/api/v1/preferences'),
        ])
        const report = {
          ...domSnap,
          consoleErrors,
          bridge,
          forwarded,
          services,
          shortcuts,
          badge,
          external,
          late,
          ofm,
          lifecycle,
          health,
          skillsCount: countItems(skills),
          mcpPresetCount: countItems(mcp),
          preferences: (prefs as { preferences?: unknown } | null)?.preferences ?? null,
        }
        writeFileSync(join(captureDir, 'qa-report.json'), JSON.stringify(report, null, 2), 'utf8')
      } catch (error) {
        writeFileSync(
          join(captureDir, 'qa-report.json'),
          JSON.stringify({ error: error instanceof Error ? error.message : String(error), consoleErrors }, null, 2),
          'utf8',
        )
      } finally {
        onDone()
      }
    })()
  })
}

type Probe = <T>(script: string) => Promise<T>
type Step = (step: string) => void

/** M1: is the bridge on `window`, and does its keyboard channel accept a listener? */
async function probeBridge(probe: Probe, step: Step): Promise<unknown> {
  try {
    step('phase1:start')
    const bridge = JSON.parse(await probe<string>(`JSON.stringify((() => {
      const desktop = globalThis.dshDesktop;
      const keyboardApi = desktop === undefined ? undefined : desktop.keyboard;
      const off = keyboardApi === undefined || keyboardApi.subscribe === undefined
        ? undefined
        : keyboardApi.subscribe(input => {
            console.log('QA-NATIVE:' + JSON.stringify({
              kind: input.kind,
              code: input.code,
              control: input.control,
              revisionLength: typeof input.revision === 'string' ? input.revision.length : null,
            }));
          });
      return {
        protocolVersion: desktop === undefined ? null : desktop.protocolVersion,
        platformMark: document.documentElement.dataset.platform ?? null,
        subscribe: typeof keyboardApi?.subscribe,
        setRevision: typeof keyboardApi?.setRevision,
        closeWindow: typeof keyboardApi?.closeWindow,
        shortcuts: desktop === undefined ? null : typeof desktop.shortcuts,
        shell: typeof globalThis.tzsShell,
        subscribed: typeof off === 'function',
      };
    })())`))
    step('phase1:done')
    return bridge
  } catch (error) {
    step('phase1:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * M1: close the loop from Electron's input plumbing to the Client's listener.
 *
 * Phase 2 sends straight over IPC to isolate preload stamping from Windows input;
 * phase 3 goes through `sendInputEvent`, which is the only way to prove
 * `before-input-event` runs at all.
 */
async function probeForwarding(
  probe: Probe,
  window: BrowserWindow,
  consoleMessages: readonly string[],
  keyEvents: readonly QaKeyEvent[],
  step: Step,
): Promise<unknown> {
  try {
    step('phase2:direct-send')
    window.webContents.send('tzs:shortcut-input', {
      kind: 'keyboard',
      frameName: '',
      code: 'KeyK',
      control: true,
      alt: false,
      shift: false,
      meta: false,
      repeat: false,
    })
    step('phase2:direct-sent')
    await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    step('phase2:direct-waited')
    step('phase3:send-input-event')
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F14', modifiers: ['control'] })
    step('phase3:keyDown-returned')
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F14', modifiers: ['control'] })
    step('phase3:keyUp-returned')
    // The forwarded IPC reaches the Renderer on its own turn; quitting as soon as
    // `sendInputEvent` returns kills it before the listener runs.
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_500))
    step('phase3:waited')
    step('phase3:done')
    return { seen: keyEvents, console: qaConsoleLines(consoleMessages) }
  } catch (error) {
    step('phase3:failed')
    return {
      error: error instanceof Error ? error.message : String(error),
      seen: keyEvents,
      console: qaConsoleLines(consoleMessages),
    }
  }
}

/**
 * M10: the seven Client services, by contract name, on the live Context (`19 §7` R14).
 *
 * Presence alone is not what the spec asks for — it wants the services *callable*. The
 * calls below are all reads, so a capture run exercises the real implementations without
 * moving any UI state.
 */
async function probeServices(probe: Probe, step: Step): Promise<unknown> {
  try {
    step('services:start')
    const services = JSON.parse(await probe<string>(`JSON.stringify((() => {
      const ctx = globalThis.__DSH_QA_CTX__;
      if (ctx === undefined) return { error: 'no client context' };
      const kind = (value) => value === undefined ? 'undefined' : typeof value;
      const members = (value, names) => {
        if (value === undefined) return null;
        const out = {};
        for (const name of names) out[name] = kind(value[name]);
        return out;
      };
      const seven = ['configForms', 'layout', 'pluginNavigation', 'clientModules', 'remote', 'typert', 'remoteAccess'];
      const present = {};
      for (const key of seven) present[key] = ctx.get(key) !== undefined;

      // Real calls, one per service. Each is a read with no user-visible effect.
      const calls = {};
      const attempt = (name, run) => {
        try {
          const value = run();
          calls[name] = { ok: true, value };
        } catch (error) {
          calls[name] = { ok: false, error: error instanceof Error ? error.message : String(error).slice(0, 160) };
        }
      };
      const configForms = ctx.get('configForms');
      // describe() returns the SettingsDescribeFace (the mirror itself), not a view:
      // the served namespaces live under snapshot.view, and counting the snapshot's own
      // keys would always report the same three fields.
      attempt('configForms.describe', () => {
        const snapshot = configForms.describe().getSnapshot();
        return {
          status: snapshot.status,
          namespaces: snapshot.view === undefined ? [] : snapshot.view.namespaces.map(row => row.ns),
        };
      });
      const layout = ctx.get('layout');
      attempt('layout.read', () => ({
        panel: typeof layout.panel === 'function' ? layout.panel() : (layout.getSnapshot?.().panel ?? null),
        keys: Object.keys(layout).filter(key => key !== 'ctx').sort().slice(0, 12),
      }));
      const navigation = ctx.get('pluginNavigation');
      attempt('pluginNavigation.read', () => Object.keys(navigation).sort().slice(0, 12));
      // The Client half is a ClientModuleSystem, not the Host's ClientModuleRegistry:
      // it publishes manifest (modules/plugins rows) and entries.state, and has no graph().
      const modules = ctx.get('clientModules');
      attempt('clientModules.read', () => {
        const state = modules.entries.state.getSnapshot();
        return {
          rev: typeof modules.manifest.rev === 'string' ? modules.manifest.rev.slice(0, 12) : null,
          modules: modules.manifest.modules.length,
          plugins: modules.manifest.plugins.length,
          syncing: state.syncing,
          failures: state.failures.length,
          sample: modules.manifest.modules.slice(0, 5).map(row => row.id),
        };
      });
      const remote = ctx.get('remote');
      attempt('remote.read', () => ({ host: Object.keys(remote.$host ?? {}).sort() }));
      const typert = ctx.get('typert');
      attempt('typert.list', () => {
        const rows = typert.list();
        return { count: rows.length, sample: rows.slice(0, 5).map(row => row.key) };
      });
      const remoteAccess = ctx.get('remoteAccess');
      attempt('remoteAccess.read', () => ({
        source: kind(remoteAccess.source),
        access: kind(remoteAccess.whenAccess),
        resource: kind(remoteAccess.whenResourceAccess),
      }));

      return {
        present,
        allPresent: seven.every(key => ctx.get(key) !== undefined),
        configForms: members(configForms, ['get', 'describe', 'whileServed', 'developerTools']),
        layout: members(layout, ['selectPanel', 'beginNavigation', 'toggleSidebar', 'openRightbar', 'closeRightbar']),
        pluginNavigation: members(navigation, ['openList', 'openBundle']),
        typert: members(typert, ['register', 'get', 'list']),
        remoteHost: remote === undefined ? null : Object.keys(remote.$host ?? {}).sort(),
        remoteAccess: members(remoteAccess, ['source', 'whenAccess', 'whenResourceAccess']),
        modulesAliasShared: ctx.get('modules') === ctx.get('clientModules'),
        calls,
      };
    })())`))
    step('services:done')
    return services
  } catch (error) {
    step('services:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * M1: the preference half of the bridge — a read that hydrates the Client snapshot,
 * then a write that has to land in `<userData>/keybindings.json`.
 */
async function probeShortcuts(
  probe: Probe,
  consoleMessages: readonly string[],
  keybindingsPath: string,
  step: Step,
): Promise<unknown> {
  try {
    step('shortcuts:start')
    const surface = await probe<string>(`JSON.stringify((() => {
      const api = globalThis.dshDesktop === undefined ? undefined : globalThis.dshDesktop.shortcuts;
      if (api === undefined) return { error: 'no shortcuts bridge' };
      const definitions = [{ id: 'qa.probe', defaults: { 'desktop:windows': { code: 'KeyJ', modifiers: ['control'] } } }];
      const report = (line) => console.log('QA-SHORTCUTS:' + JSON.stringify(line));
      api.get(definitions).then(
        (snapshot) => {
          report({ step: 'get', status: snapshot.status, sequence: snapshot.sequence, revisionLength: snapshot.revision.length, usingDefaults: snapshot.usingDefaults });
          return api.edit({ type: 'set', id: 'qa.probe', binding: { code: 'KeyK', modifiers: ['control'] } }, snapshot.revision);
        },
      ).then(
        (result) => report({ step: 'edit', status: result.status, sequence: result.snapshot.sequence, revision: result.snapshot.revision.length, document: JSON.stringify(result.snapshot.document) }),
        (error) => report({ step: 'failed', message: error instanceof Error ? error.message : String(error).slice(0, 200) }),
      );
      return { get: typeof api.get, edit: typeof api.edit, subscribe: typeof api.subscribe, recording: typeof api.recording };
    })())`)
    step('shortcuts:kicked')
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_200))
    step('shortcuts:done')
    return {
      surface: JSON.parse(surface),
      console: consoleMessages.filter((line) => line.startsWith('QA-SHORTCUTS:')),
      file: existsSync(keybindingsPath) ? readFileSync(keybindingsPath, 'utf8') : null,
    }
  } catch (error) {
    step('shortcuts:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * M1 readout: prove the WorkBuddy credit badge owns its composer seat, then open a
 * Session on the WorkBuddy provider and look for the rendered pill in the DOM.
 */
async function probeBadge(
  probe: Probe,
  consoleMessages: readonly string[],
  capture: (name: string) => Promise<void>,
  step: Step,
): Promise<unknown> {
  try {
    step('badge:start')
    const surface = await probe<string>(`JSON.stringify((() => {
      const ctx = globalThis.__DSH_QA_CTX__;
      if (ctx === undefined) return { error: 'no client context' };
      const slots = ctx.get('slots');
      if (slots === undefined) return { error: 'no slots service' };
      const idsOf = (key) => slots.entries(key).map((entry) => entry.options && entry.options.id);
      const right = idsOf('conversation.input.right');
      const label = idsOf('conversation.input.model.label');
      const report = (line) => console.log('QA-BADGE:' + JSON.stringify(line));
      report({ step: 'slots', right, label });
      const sessions = ctx.get('sessions');
      const remote = ctx.get('remote');
      const workspace = ctx.get('uiWorkspace');
      if (sessions === undefined || remote === undefined || workspace === undefined) {
        return { error: 'missing services', right, label };
      }
      sessions.create({}).then(
        async (id) => {
          globalThis.__DSH_QA_BADGE_ID__ = id;
          report({ step: 'created', id });
          const picked = await remote.session.selectModel({ sessionId: id, provider: 'workbuddy', model: 'deepseek-v4-flash' });
          report({ step: 'selected', ok: picked.ok, value: picked.ok ? picked.value : picked.error });
          workspace.openSession(id);
          report({ step: 'opened', id });
          // A fresh Session is created after the control baseline, so its projection
          // store holds nothing until something asks the Host to observe it.
          const forms = ctx.get('configForms');
          const describe = forms === undefined ? undefined : forms.describe();
          const ensured = describe === undefined ? Promise.resolve() : describe.ensure();
          Promise.all([sessions.refreshProjections(id), ensured]).then(
            () => {
              report({ step: 'refreshed', id });
              // Ask the Host directly: an absent key means the unit never registered,
              // a null pair means it folded without seeing the model/selection event.
              remote.session.projections({ sessionId: id }).then(
                (raw) => {
                  const value = raw.ok === true ? raw.value : undefined;
                  report({
                    step: 'host',
                    ok: raw.ok,
                    kind: value === undefined || value === null ? null : value.kind,
                    keys: value === undefined || value === null || value.values === undefined
                      ? null
                      : Object.keys(value.values),
                    modelSelection: value === undefined || value === null || value.values === undefined
                      ? null
                      : value.values.modelSelection,
                    asOfSeq: value === undefined || value === null ? null : value.asOfSeq,
                  });
                },
                (error) => report({ step: 'host-failed', message: String((error && error.message) || error).slice(0, 200) }),
              );
            },
            (error) => report({ step: 'refresh-failed', message: String((error && error.message) || error).slice(0, 200) }),
          );
        },
        (error) => report({ step: 'create-failed', message: String((error && error.message) || error).slice(0, 200) }),
      );
      return { right, label };
    })())`)
    step('badge:kicked')
    await new Promise((resolveWait) => setTimeout(resolveWait, 6_000))
    await capture('badge.png')
    const dom = JSON.parse(await probe<string>(`JSON.stringify((() => {
      const pills = document.querySelectorAll('.dsm-workbuddy-composer-credits');
      const trigger = document.querySelector('.dsm-workbuddy-composer-credits-trigger');
      const text = (document.body.innerText || '');
      const wb = [...document.querySelectorAll('[class*="dsm-workbuddy"]')].map((el) => el.className).slice(0, 8);
      return {
        pills: pills.length,
        trigger: trigger === null ? null : (trigger.textContent || '').slice(0, 80),
        mentionsCredits: /积分|credit/i.test(text),
        workbuddyNodes: wb,
        bodyStart: text.replace(/\\s+/g, ' ').slice(0, 300),
      };
    })())`))
    const gate = JSON.parse(await probe<string>(`JSON.stringify((() => {
      const ctx = globalThis.__DSH_QA_CTX__;
      const id = globalThis.__DSH_QA_BADGE_ID__;
      if (ctx === undefined || id === undefined) return { error: 'no session' };
      const sessions = ctx.get('sessions');
      const entry = sessions.list.getSnapshot().projectionsBySession[id];
      const values = entry === undefined ? undefined : entry.values;
      const modelSelection = values === undefined ? undefined : values.modelSelection;
      const forms = ctx.get('configForms');
      const describe = forms === undefined ? null : forms.describe().getSnapshot();
      const namespaces = describe === null || describe.view === undefined ? [] : describe.view.namespaces.map((row) => row.ns);
      const ns = namespaces.find((name) => /workbuddy/i.test(name));
      let settingsValue;
      if (forms !== undefined && ns !== undefined) {
        const scope = forms.get(ns);
        const snapshot = scope === undefined ? undefined : scope.getSnapshot();
        settingsValue = snapshot === undefined ? undefined : snapshot.value;
      }
      const regions = settingsValue === undefined || settingsValue === null ? undefined : settingsValue.regions;
      return {
        projectionState: entry === undefined ? null : entry.state,
        modelSelection: modelSelection === undefined ? null : modelSelection,
        namespaces,
        namespace: ns === undefined ? null : ns,
        regions: regions === undefined ? null : regions,
        entryIds: ctx.get('slots').entries('conversation.input.right').map((e) => e.options && e.options.id),
      };
    })())`))
    // The pill's number is `usage.credits.total` (floored, grouped), so read both routes
    // from the page while the plugin is active: a bare Host has no such route until it
    // mounts. A rendered `—` has three different causes — signed out, a failed billing
    // call, or a signed-in account carrying no figure — and only the structured fields
    // tell them apart, so they are recorded verbatim rather than parsed out of `sample`.
    const credits = JSON.parse(await probe<string>(`(async () => {
      const grab = async (path) => {
        try {
          const response = await fetch(path, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
          const text = await response.text();
          let body;
          try { body = JSON.parse(text); } catch { body = undefined; }
          return { path, status: response.status, body, text: body === undefined ? text.slice(0, 200) : undefined };
        } catch (error) {
          return { path, status: null, error: String((error && error.message) || error).slice(0, 200) };
        }
      };
      const usage = await grab('/plugins/dsh-connect-workbuddy/usage');
      const panel = await grab('/plugins/dsh-connect-workbuddy/account-credits');
      const u = usage.body;
      const rows = panel.body !== undefined && Array.isArray(panel.body.accounts) ? panel.body.accounts : [];
      const selected = rows.find((row) => row.selected === true);
      const total = u !== undefined && u.status === 'signed-in' && u.credits !== undefined ? u.credits.total : undefined;
      return JSON.stringify({
        usage: usage.status === null
          ? { path: usage.path, status: null, error: usage.error }
          : {
              path: usage.path,
              status: usage.status,
              body: u === undefined
                ? { text: usage.text }
                : {
                    status: u.status,
                    creditsTotal: total,
                    creditsError: u.creditsError,
                    checkinError: u.checkinError,
                    credentialRejected: u.credentialRejected,
                    accountId: u.accountId,
                    accountName: u.accountName,
                    domain: u.domain,
                    region: u.region,
                    source: u.source,
                    tokenExpiresAtMs: u.tokenExpiresAtMs,
                    showCreditsInMainUi: u.showCreditsInMainUi,
                    creditPosition: u.creditPosition,
                    accounts: Array.isArray(u.accounts) ? u.accounts.length : undefined,
                    newModelIds: Array.isArray(u.newModelIds) ? u.newModelIds.length : undefined,
                    message: u.message,
                    searchedPaths: u.searchedPaths,
                  },
            },
        panel: panel.status === null
          ? { path: panel.path, status: null, error: panel.error }
          : {
              path: panel.path,
              status: panel.status,
              accounts: rows.length,
              selected: selected === undefined
                ? null
                : { id: selected.id, accountName: selected.accountName, credits: selected.credits },
            },
        expectedText: total === undefined ? null : Math.floor(total).toLocaleString('en-US'),
      });
    })()`))
    step('badge:done')
    // The readout is only "the logged-in figure" when the pill's own text is the formatted
    // balance the Host reported; everything else is a `—` that needs a reason attached.
    const triggerText = dom === null || typeof dom !== 'object' ? null : dom.trigger
    const expected = credits === null || typeof credits !== 'object' ? null : credits.expectedText
    const display = {
      trigger: triggerText,
      expected,
      matches: typeof expected === 'string' && typeof triggerText === 'string' ? triggerText.includes(expected) : null,
    }
    return {
      surface: JSON.parse(surface),
      console: consoleMessages.filter((line) => line.startsWith('QA-BADGE:')),
      dom,
      gate,
      credits,
      display,
    }
  } catch (error) {
    step('badge:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Sample B: watch the Client move the installed plugin off `client_mounting`, then
 * record which catalog entries it contributed.
 */
async function probeExternal(connection: HostConnection, setup: QaExternalSetup | undefined, step: Step): Promise<unknown> {
  if (setup === undefined) return { skipped: true }
  const call = async (path: string): Promise<unknown> => {
    const res = await fetch(`${connection.origin}${path}`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
    })
    return res.json()
  }
  try {
    step('external:start')
    let state: string | null = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const list = (await call('/api/v1/plugins')) as { items?: Array<{ id: string; state?: string }> }
      state = list.items?.find((item) => item.id === setup.plugin.id)?.state ?? null
      if (state === 'active') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 250))
    }
    const providers = (await call('/api/v1/llm/providers')) as { items?: Array<{ id: string }> }
    const models = (await call('/api/v1/llm/models?includeHidden=true')) as {
      items?: Array<{ provider: string; id: string; origin?: string; contested?: boolean }>
    }
    const providerIds = (providers.items ?? []).map((item) => item.id)
    const modelKeys = (models.items ?? []).map((item) => `${item.provider}/${item.id}`)
    const byProvider: Record<string, number> = {}
    const byOrigin: Record<string, number> = {}
    const externalModels: string[] = []
    const contestedModels: string[] = []
    for (const model of models.items ?? []) {
      byProvider[model.provider] = (byProvider[model.provider] ?? 0) + 1
      const origin = model.origin ?? 'canonical'
      byOrigin[origin] = (byOrigin[origin] ?? 0) + 1
      if (origin === 'external') externalModels.push(`${model.provider}/${model.id}`)
      if (model.contested === true) contestedModels.push(`${model.provider}/${model.id}`)
    }
    step(`external:done:${String(state ?? 'missing')}`)
    return {
      registered: setup.plugin,
      state,
      providers: providerIds,
      byProvider,
      byOrigin,
      externalModels: externalModels.slice(0, 20),
      contestedCount: contestedModels.length,
      contestedModels: contestedModels.slice(0, 20),
      modelCount: modelKeys.length,
      addedProviders: providerIds.filter((id) => !setup.baseline.providers.includes(id)),
      addedModels: modelKeys.filter((key) => !setup.baseline.models.includes(key)),
      // The fixed artifacts reuse the Host's own provider ids, so R13 row 1 keeps the
      // canonical descriptors and `added*` legitimately stays empty.
      collidedWithCanonical: providerIds.length === setup.baseline.providers.length,
    }
  } catch (error) {
    step('external:failed')
    return { registered: setup.plugin, error: error instanceof Error ? error.message : String(error) }
  }
}

function qaConsoleLines(messages: readonly string[]): string[] {
  return messages.filter((line) => line.startsWith('QA-NATIVE:') || line.startsWith('QA-PRELOAD:'))
}

/**
 * Register a second artifact **after** the page booted, and watch it settle.
 *
 * This is the only way to prove the kernel's plugin poll works: the Host never
 * pushes plugin changes, so before the poll a late registration was invisible to
 * the Client and the Host failed it at its 30 s `client_mounting` deadline.
 */
async function probeLateRegistration(connection: HostConnection, step: Step): Promise<unknown> {
  const dir = process.env['TZS_QA_PLUGIN_LATE_DIR']?.trim()
  if (dir === undefined || dir.length === 0) return { skipped: true }
  const call = async (path: string): Promise<unknown> => {
    const res = await fetch(`${connection.origin}${path}`, {
      headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
    })
    return res.json()
  }
  try {
    step('late:start')
    const res = await fetch(`${connection.origin}/api/v1/plugins/register-local`, {
      method: 'POST',
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: dir }),
    })
    const plugin = (await res.json()) as QaPluginSummary
    const started = Date.now()
    const transitions: string[] = []
    let state: string | null = null
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const list = (await call('/api/v1/plugins')) as { items?: Array<{ id: string; state?: string }> }
      const next = list.items?.find((item) => item.id === plugin.id)?.state ?? null
      if (next !== state) {
        transitions.push(`${String(Date.now() - started)}ms:${String(next)}`)
        state = next
      }
      if (state === 'active' || state === 'failed') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    }
    step(`late:done:${String(state ?? 'missing')}`)
    return {
      path: dir,
      id: plugin.id ?? null,
      registeredState: plugin.state ?? null,
      finalState: state,
      elapsedMs: Date.now() - started,
      transitions,
    }
  } catch (error) {
    step('late:failed')
    return { path: dir, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Sample B (OFM): after `dsh-our-free-model` reaches `active`, switch the live session's
 * model to `qodercn/auto` and observe `.ofm_composerpill` in the real BrowserWindow DOM.
 */
async function probeOfmBadge(
  probe: Probe,
  late: unknown,
  capture: (name: string) => Promise<void>,
  step: Step,
): Promise<unknown> {
  const lateRecord = late as { finalState?: string; id?: string } | null
  if (lateRecord?.finalState !== 'active') return { skipped: true, reason: 'late plugin not active' }
  try {
    step('ofm:start')
    const switched = JSON.parse(await probe<string>(`(async () => {
      const ctx = globalThis.__DSH_QA_CTX__;
      if (ctx === undefined) return JSON.stringify({ error: 'no ctx' });
      const remote = ctx.get('remote');
      const sessions = ctx.get('sessions');
      const workspace = ctx.get('uiWorkspace');
      if (remote === undefined || sessions === undefined || workspace === undefined) {
        return JSON.stringify({ error: 'missing services' });
      }
      const ofmId = await sessions.create({});
      const picked = await remote.session.selectModel({ sessionId: ofmId, provider: 'qodercn', model: 'auto' });
      workspace.openSession(ofmId);
      await sessions.refreshProjections(ofmId);
      const hostProj = await remote.session.projections({ sessionId: ofmId });
      const entry = sessions.list.getSnapshot().projectionsBySession[ofmId];
      const modelSelection = entry === undefined || entry.values === undefined ? null : (entry.values.modelSelection ?? null);
      return JSON.stringify({
        sessionId: ofmId,
        ok: picked.ok,
        value: picked.ok ? picked.value : picked.error,
        modelSelection,
        hostModelSelection: hostProj.ok && hostProj.value && hostProj.value.values ? hostProj.value.values.modelSelection : null,
      });
    })()`))
    await new Promise((resolveWait) => setTimeout(resolveWait, 3_500))
    await capture('ofm-badge.png')
    const dom = JSON.parse(await probe<string>(`JSON.stringify((() => {
      const pills = [...document.querySelectorAll('.ofm_composerpill')];
      const texts = pills.map((el) => (el.textContent || '').trim()).filter(Boolean);
      const bodyStart = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300);
      return {
        pills: pills.length,
        text: texts[0] ?? null,
        texts,
        bodyStart,
      };
    })())`))
    step(`ofm:done:${String(dom.pills ?? 0)}`)
    return {
      switched,
      ...dom,
    }
  } catch (error) {
    step('ofm:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * S16.3 / Sample E on the current built artifacts:
 * - Part A: toggle WorkBuddy off -> verify 404 routes/bundle, contestedCount=0, OFM active,
 *   client Fiber disposal -> toggle back on -> fresh generation active, 200 routes/bundle,
 *   contestedCount=30 -> stale generation report 409 conflict (fresh traceId) + same-gen 200 replay.
 * - Part B: register an isolated missing-service plugin in `captureDir` -> 201 client_mounting ->
 *   30 s timeout to failed -> 404 bundle -> late success report 409 conflict (fresh traceId) ->
 *   WorkBuddy and OFM remain active in the same window.
 */
async function probeLifecycleAndTimeout(
  connection: HostConnection,
  setup: QaExternalSetup | undefined,
  probe: Probe,
  captureDir: string,
  step: Step,
): Promise<unknown> {
  if (process.env['TZS_QA_VERIFY_LIFECYCLE'] !== '1') return { skipped: true }
  const authHeaders = {
    'x-tzs-request': '1',
    authorization: `Bearer ${connection.token}`,
    'content-type': 'application/json',
  }
  const getJson = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${connection.origin}${path}`, { headers: authHeaders })
    return res.json() as Promise<T>
  }
  const postJson = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${connection.origin}${path}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(body),
    })
    const text = await res.text()
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(text) as Record<string, unknown> } catch { parsed = { raw: text.slice(0, 200) } }
    return { status: res.status, body: parsed }
  }
  const statusOf = async (path: string): Promise<number> => {
    const res = await fetch(`${connection.origin}${path}`)
    return res.status
  }
  const contestedCountOf = async (): Promise<number> => {
    const models = await getJson<{ items?: Array<{ contested?: boolean }> }>('/api/v1/llm/models?includeHidden=true')
    return (models.items ?? []).filter((item) => item.contested === true).length
  }
  const findPlugin = async (id: string): Promise<{ id: string; state?: string; generation?: string; hostLoaded?: boolean; error?: string; lastError?: string; errorMessage?: string } | undefined> => {
    const list = await getJson<{ items?: Array<{ id: string; state?: string; generation?: string; hostLoaded?: boolean; error?: string; lastError?: string; errorMessage?: string }> }>('/api/v1/plugins')
    return list.items?.find((item) => item.id === id)
  }

  try {
    step('lifecycle:start')
    const targetId = setup?.plugin.id ?? 'dsh-connect-workbuddy'
    const beforePlugin = await findPlugin(targetId)
    const gen1 = beforePlugin?.generation ?? null
    const usageBefore = await statusOf('/plugins/dsh-connect-workbuddy/usage')
    const bundleBefore = await statusOf(`/modules/${targetId}/client.js`)
    const contestedBefore = await contestedCountOf()

    // --- Part A: Toggle off -> verify 404/0/OFM active -> wait client disposal -> toggle on ---
    const toggleOff = await postJson('/api/v1/plugins/toggle', { id: targetId, enabled: false })
    const usageAfterDisable = await statusOf('/plugins/dsh-connect-workbuddy/usage')
    const bundleAfterDisable = await statusOf(`/modules/${targetId}/client.js`)
    const contestedAfterDisable = await contestedCountOf()
    const ofmWhileDisabled = (await findPlugin('dsh-our-free-model'))?.state ?? null

    // Wait > 5 s for `kernel-plugins` poll to dispose the client Fiber cleanly.
    await new Promise((resolveWait) => setTimeout(resolveWait, 5_500))
    const pillsWhileDisabled = await probe<number>(`document.querySelectorAll('.dsm-workbuddy-composer-credits').length`)

    const toggleOn = await postJson('/api/v1/plugins/toggle', { id: targetId, enabled: true })
    const gen2 = typeof toggleOn.body['generation'] === 'string' ? toggleOn.body['generation'] : null
    let reenabledState: string | null = typeof toggleOn.body['state'] === 'string' ? toggleOn.body['state'] : null
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const row = await findPlugin(targetId)
      reenabledState = row?.state ?? null
      if (reenabledState === 'active' || reenabledState === 'failed') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    }
    const usageAfterReenable = await statusOf('/plugins/dsh-connect-workbuddy/usage')
    const bundleAfterReenable = await statusOf(`/modules/${targetId}/client.js`)
    const contestedAfterReenable = await contestedCountOf()

    const staleReport = gen1 === null
      ? { status: 0, body: { skipped: true } }
      : await postJson('/api/v1/plugins/client-status', { id: targetId, ok: true, generation: gen1 })
    const replayReport = gen2 === null
      ? { status: 0, body: { skipped: true } }
      : await postJson('/api/v1/plugins/client-status', { id: targetId, ok: true, generation: gen2 })

    step('lifecycle:toggle-done')

    // --- Part B: Golden Sample E (missing-service 30 s timeout -> failed -> late 409) ---
    const missingId = 's16-missing-svc-probe'
    const missingDir = join(captureDir, 'missing-svc-plugin')
    mkdirSync(missingDir, { recursive: true })
    writeFileSync(
      join(missingDir, 'package.json'),
      JSON.stringify({
        name: missingId,
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js', './client': './client.js' },
        tzs: { client: { platform: 'web' } },
      }),
      'utf8',
    )
    writeFileSync(join(missingDir, 'index.js'), 'export function apply() {}\n', 'utf8')
    writeFileSync(
      join(missingDir, 'client.js'),
      `window.__ModuleLoader__.load({ id: '${missingId}', factory: () => ({ name: '${missingId}', inject: ['s16-always-missing-service'], apply() {} }) });\n`,
      'utf8',
    )

    const timeoutStarted = Date.now()
    const regMissing = await postJson('/api/v1/plugins/register-local', { path: missingDir })
    const missingGen = typeof regMissing.body['generation'] === 'string' ? regMissing.body['generation'] : null
    let missingState: string | null = typeof regMissing.body['state'] === 'string' ? regMissing.body['state'] : null
    let missingError: string | null = null
    for (let attempt = 0; attempt < 90; attempt += 1) {
      const row = await findPlugin(missingId)
      missingState = row?.state ?? null
      missingError = row?.lastError ?? row?.error ?? row?.errorMessage ?? null
      if (missingState === 'failed' || missingState === 'active') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    }
    const timeoutElapsedMs = Date.now() - timeoutStarted
    const bundleAfterFail = await statusOf(`/modules/${missingId}/client.js`)
    const lateReport = missingGen === null
      ? { status: 0, body: { skipped: true } }
      : await postJson('/api/v1/plugins/client-status', { id: missingId, ok: true, generation: missingGen })
    const workbuddyStillActive = (await findPlugin(targetId))?.state === 'active'
    const ofmStillActive = (await findPlugin('dsh-our-free-model'))?.state === 'active'

    step('lifecycle:done')
    const extractError = (payload: Record<string, unknown>): { code: string | null; traceId: string | null } => {
      const err = payload['error'] as { code?: string; traceId?: string } | undefined
      return {
        code: typeof err?.code === 'string' ? err.code : null,
        traceId: typeof err?.traceId === 'string' ? err.traceId : null,
      }
    }
    const staleErr = extractError(staleReport.body)
    const lateErr = extractError(lateReport.body)
    return {
      toggle: {
        id: targetId,
        gen1,
        gen2,
        genChanged: gen1 !== null && gen2 !== null && gen1 !== gen2,
        usageBefore,
        bundleBefore,
        contestedBefore,
        disableStatus: toggleOff.status,
        disabledState: toggleOff.body['state'] ?? null,
        disabledHostLoaded: toggleOff.body['hostLoaded'] ?? null,
        usageAfterDisable,
        bundleAfterDisable,
        contestedAfterDisable,
        ofmStateWhileDisabled: ofmWhileDisabled,
        pillsWhileDisabled,
        enableStatus: toggleOn.status,
        enableInitialState: toggleOn.body['state'] ?? null,
        reenabledState,
        usageAfterReenable,
        bundleAfterReenable,
        contestedAfterReenable,
        staleStatus: staleReport.status,
        staleErrorCode: staleErr.code,
        staleTraceId: staleErr.traceId,
        replayStatus: replayReport.status,
        replayState: replayReport.body['state'] ?? null,
      },
      timeout: {
        id: missingId,
        registeredStatus: regMissing.status,
        initialState: regMissing.body['state'] ?? null,
        generation: missingGen,
        finalState: missingState,
        elapsedMs: timeoutElapsedMs,
        error: missingError,
        bundleAfterFail,
        lateReportStatus: lateReport.status,
        lateReportErrorCode: lateErr.code,
        lateReportTraceId: lateErr.traceId,
        workbuddyStillActive,
        ofmStillActive,
      },
    }
  } catch (error) {
    step('lifecycle:failed')
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function countItems(payload: unknown): number {
  const items = (payload as { items?: unknown[] } | null)?.items
  return Array.isArray(items) ? items.length : 0
}

async function apiProbe(connection: HostConnection, path: string): Promise<unknown> {
  const res = await fetch(`${connection.origin}${path}`, {
    headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
  })
  return res.json()
}
