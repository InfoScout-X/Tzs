// reuse-exempt: Tzs-only CUA Shell settings and native confirmation UI.
import { useEffect, useState, type ReactElement } from 'react'
import { Button, StateDot } from '@tzs/client-ui-primitives'
import { desktopCua, type CuaSettingsRule, type CuaSettingsState } from '../api/desktop-settings.ts'

export function CuaSettings({ zh }: { readonly zh: boolean }): ReactElement {
  const t = (cn: string, en: string) => zh ? cn : en
  const bridge = desktopCua()
  const [live, setLive] = useState<CuaSettingsState>()
  const [draft, setDraft] = useState<readonly CuaSettingsRule[]>()
  const [busy, setBusy] = useState(false)
  const [killing, setKilling] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (bridge === undefined) return
    let active = true
    let pending = false
    function poll(): void {
      if (pending || bridge === undefined) return
      pending = true
      void bridge.getState().then(value => { if (active) setLive(value) }, () => {
        if (active) setError(true)
      }).finally(() => { pending = false })
    }
    if (!busy && !killing) poll()
    const timer = !busy && !killing ? setInterval(poll, 1_500) : undefined
    return () => { active = false; clearInterval(timer) }
  }, [bridge, busy, killing])

  const mutate = async (operation: () => Promise<CuaSettingsState>, saved = false): Promise<void> => {
    setBusy(true)
    setError(false)
    try {
      setLive(await operation())
      if (saved) setDraft(undefined)
    } catch { setError(true) } finally { setBusy(false) }
  }
  const kill = async (): Promise<void> => {
    if (bridge === undefined) return
    setKilling(true)
    setError(false)
    try { setLive(await bridge.kill()) } catch { setError(true) } finally { setKilling(false) }
  }

  const rules = draft ?? live?.rules ?? []
  const update = (index: number, patch: Partial<CuaSettingsRule>) => {
    setDraft(rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule))
  }
  const invalid = rules.length === 0 || rules.length > 64 || rules.some(rule => {
    const path = rule.executablePath?.trim()
    const fields = [rule.windowTitle, rule.processName, path ?? '']
    return !rule.windowTitle.trim() || !rule.processName.trim() ||
      fields.some(value => /[?*\u0000-\u001F\u007F]/u.test(value)) ||
      (!!path && (!/^[A-Za-z]:[\\/].+\.exe$/iu.test(path) ||
        path.slice(3).split(/[\\/]/u).some(part => part === '' || part === '.' || part === '..')))
  })
  const armed = live?.status === 'armed'
  return <section className="tzs-settings-card tzs-desktop-feature-settings">
    <h2>{t('桌面控制（CUA）', 'Desktop control (CUA)')}</h2>
    <p>{t('仅允许控制指定窗口。编辑白名单或启用需要在系统确认框中确认；按实体 Esc 可以急停。',
      'Only approved windows can be controlled. A native confirmation is required to edit the allowlist or enable control. Press Escape to stop immediately.')}</p>
    <p role="status"><StateDot state={armed ? 'done' : live?.status === 'hotkey-conflict' ? 'error' : 'idle'} />{' '}
      {live?.status === 'hotkey-conflict' ? t('Esc 热键注册失败，未启用', 'Escape unavailable; control was not enabled')
        : armed ? t('已武装 · Esc 已注册', 'Armed · Escape registered') : t('未启用', 'Off')}
      {live?.lastKillAt !== null && live?.lastKillAt !== undefined && <> · {t('上次急停', 'Last stop')}: {new Date(live.lastKillAt).toLocaleString(zh ? 'zh-CN' : 'en')}</>}
    </p>
    {error && <p role="alert">{t('操作未完成：已取消确认、规则无效，或桌面控制暂不可用。', 'Action not completed: confirmation was cancelled, the rule is invalid, or desktop control is unavailable.')}</p>}
    {bridge === undefined || live?.supported === false ? <p>{t('仅受支持的 Tzs 桌面客户端可配置。', 'Available only in a supported Tzs desktop app.')}</p>
      : live === undefined ? <p>{t('正在读取桌面状态…', 'Reading desktop status…')}</p>
        : <>
          <label><input type="checkbox" checked={live.enabled} disabled={busy || killing || (!live.enabled && (draft !== undefined || invalid))}
            onChange={event => { const enabled = event.target.checked; void mutate(() => bridge.setEnabled(enabled)) }} />
            {t('启用桌面控制', 'Enable desktop control')}</label>
          <Button disabled={killing} onClick={() => { void kill() }}>{t('立即急停', 'Stop immediately')}</Button>
          <h3>{t('允许窗口', 'Allowed windows')}</h3>
          {rules.length === 0 && <p>{t('还没有规则。未匹配的窗口会被拒绝。', 'No rules yet. Unmatched windows are blocked.')}</p>}
          {rules.map((rule, i) => <fieldset key={i} disabled={busy || killing}>
            <legend>{t('规则', 'Rule')} {i + 1}</legend>
            <label>{t('窗口标题', 'Window title')}<input value={rule.windowTitle} onChange={e => { update(i, { windowTitle: e.target.value }) }} /></label>
            <label>{t('进程名', 'Process name')}<input value={rule.processName} onChange={e => { update(i, { processName: e.target.value }) }} /></label>
            <label>{t('可执行文件绝对路径', 'Absolute executable path')}<input value={rule.executablePath ?? ''}
              onChange={e => { update(i, { executablePath: e.target.value }) }} /></label>
            <Button onClick={() => { setDraft(rules.filter((_, index) => index !== i)) }}>{t('删除规则', 'Remove rule')}</Button>
          </fieldset>)}
          {draft !== undefined && invalid && <p role="alert">{t('白名单须有 1–64 条规则，每条必须填写准确的窗口标题和进程名，不能有通配符。可选路径必须是本机 .exe 的绝对路径。', 'Use 1–64 rules with an exact window title and process name. No wildcards. The optional path must be a local absolute .exe path.')}</p>}
          <div className="tzs-desktop-feature-actions">
            <Button disabled={busy || killing || rules.length >= 64} onClick={() => { setDraft([...rules, { windowTitle: '', processName: '' }]) }}>{t('添加规则', 'Add rule')}</Button>
            <Button disabled={busy || killing || draft === undefined || invalid}
              onClick={() => { void mutate(() => bridge.saveAllowlist(rules.map(rule => ({
                windowTitle: rule.windowTitle.trim(), processName: rule.processName.trim(),
                ...(rule.executablePath?.trim() ? { executablePath: rule.executablePath.trim() } : {}),
              }))), true) }}>{t('保存白名单', 'Save allowlist')}</Button>
            {draft !== undefined && <Button disabled={busy} onClick={() => { setDraft(undefined) }}>{t('放弃更改', 'Discard changes')}</Button>}
          </div>
        </>}
  </section>
}
