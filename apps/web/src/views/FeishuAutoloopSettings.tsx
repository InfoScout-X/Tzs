// reuse-exempt: Tzs-only managed Autoloop and Feishu settings UI.
import { useEffect, useState, type ReactElement } from 'react'
import { Button, StateDot } from '@tzs/client-ui-primitives'
import type { AutoloopConfig, AutoloopRule, AutoloopSettingsView, FeishuProbe } from '../api/desktop-settings.ts'
import type { TzsHostClient } from '../api/host-client.ts'

const CONFIG = '/api/v1/autoloop/config'
const PROBE = '/api/v1/autoloop/feishu/probe'

export function FeishuAutoloopSettings({ client, zh }: {
  readonly client: TzsHostClient | null
  readonly zh: boolean
}): ReactElement {
  const t = (cn: string, en: string) => zh ? cn : en
  const shell = typeof window === 'undefined' ? undefined : window.tzsShell
  const [live, setLive] = useState<AutoloopSettingsView>()
  const [draft, setDraft] = useState<AutoloopConfig>()
  const [newAnswerer, setNewAnswerer] = useState('')
  const [probe, setProbe] = useState<FeishuProbe | null>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'read' | 'save' | 'probe' | 'pick'>()
  useEffect(() => {
    setLive(undefined)
    setDraft(undefined)
    setProbe(undefined)
  }, [client])
  useEffect(() => {
    if (client === null || busy) return
    let active = true
    let pending = false
    const controller = new AbortController()
    const poll = (): void => {
      if (pending) return
      pending = true
      void client.get<AutoloopSettingsView>(CONFIG, controller.signal).then(value => {
        if (active) { setLive(value); setError(current => current === 'read' ? undefined : current) }
      }, () => {
        if (active) setError('read')
      }).finally(() => { pending = false })
    }
    poll()
    const timer = setInterval(poll, 2_500)
    return () => { active = false; controller.abort(); clearInterval(timer) }
  }, [client, busy])

  const shown = draft ?? live?.config
  const update = (patch: Partial<AutoloopConfig>) => { if (shown !== undefined) setDraft({ ...shown, ...patch }) }
  const feishu = (patch: Partial<AutoloopConfig['feishu']>) => {
    if (shown !== undefined) update({ feishu: { ...shown.feishu, ...patch } })
  }
  const editRule = (index: number, patch: Partial<AutoloopRule>) => {
    if (shown !== undefined) update({ rules: shown.rules.map((item, i) => i === index ? { ...item, ...patch } : item) })
  }
  const cliPath = shown?.feishu.larkCliPath
  const perform = async (kind: 'save' | 'probe' | 'pick', op: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try { await op() } catch { setError(kind) } finally { setBusy(false) }
  }
  const openId = (value: string) => /^ou_[A-Za-z0-9_-]+$/u.test(value.trim())
  const invalid = shown !== undefined && ((shown.enabled && shown.workspaceDir.trim() === '') ||
    (shown.feishu.enabled && !openId(shown.feishu.userId)) ||
    shown.rules.some(rule => rule.name.trim() === '' || rule.prompt.trim() === '' ||
      ('cron' in rule.when ? rule.when.cron.trim() === '' : rule.when.source.trim() === '' || rule.when.type.trim() === '')))
  const runtime = live?.feishu ?? 'off'
  const checked = probe === undefined ? live?.probe : probe
  const disabled = busy || live?.readOnly === true
  return <section className="tzs-settings-card tzs-desktop-feature-settings">
    <h2>{t('飞书与自动循环', 'Feishu & Autoloop')}</h2>
    <p>{t('默认关闭。只向已配置的接收人发送审批卡片。本页不收集密钥或令牌。', 'Off by default. Approval cards go only to the configured recipient. This page does not collect secrets or tokens.')}</p>
    <p role="status"><StateDot state={runtime === 'listening' ? 'done' : runtime === 'unavailable' ? 'error' : 'idle'} />{' '}
      {runtime === 'listening' ? t('正在监听', 'Listening') : runtime === 'unavailable' ? t('飞书不可用', 'Feishu unavailable') : t('未启用', 'Off')}
    </p>
    {error && <p role="alert">{error === 'read'
      ? t('无法读取设置，请确认本机 Host 已启动且当前用户有管理权限。', 'Could not read settings. Check the local Host and your admin permissions.')
      : error === 'save' ? t('未保存：请检查目录、接收人、规则格式及当前运行状态。', 'Not saved. Check the workspace, recipient, rule format, and runtime status.')
        : t('操作未完成，请核对选择和 lark-cli 安装。', 'Action not completed. Check the selection and your lark-cli installation.')}</p>}
    {live?.readOnly && <p>{t('由命令行配置启动，桌面配置只读。', 'Command-line configuration is active; desktop settings are read-only.')}</p>}
    {(shown === undefined || client === null) ? <p>{client === null ? t('本机 Host 未连接。', 'Local Host not connected.') : t('正在读取配置…', 'Loading configuration…')}</p> : <>
      <fieldset disabled={disabled}>
        <legend>{t('自动循环', 'Autoloop')}</legend>
        <label><input type="checkbox" checked={shown.enabled} onChange={e => { update({ enabled: e.target.checked }) }} /> {t('启用自动循环', 'Enable Autoloop')}</label>
        <label>{t('绑定工作区', 'Bound workspace')}<input value={shown.workspaceDir} onChange={e => { update({ workspaceDir: e.target.value }) }} /></label>
        {shell?.pickDirectory && <Button onClick={() => { void perform('pick', async () => {
          const path = await shell.pickDirectory()
          if (path) update({ workspaceDir: path })
        }) }}>{t('选择工作区', 'Choose workspace')}</Button>}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>{t('飞书', 'Feishu')}</legend>
        <label><input type="checkbox" checked={shown.feishu.enabled} onChange={e => { feishu({ enabled: e.target.checked }) }} /> {t('启用飞书', 'Enable Feishu')}</label>
        <label>{t('lark-cli 路径', 'lark-cli path')}<input readOnly value={cliPath ?? ''} placeholder="PATH" /></label>
        <div className="tzs-desktop-feature-actions">
          {shell?.pickLarkCli && <Button onClick={() => { void perform('pick', async () => {
            const path = await shell.pickLarkCli?.()
            if (path) { feishu({ larkCliPath: path }); setProbe(null) }
          }) }}>{t('选择并确认 CLI', 'Choose and approve CLI')}</Button>}
          {cliPath && <Button onClick={() => {
            const { larkCliPath: _path, ...rest } = shown.feishu
            update({ feishu: rest }); setProbe(null)
          }}>{t('使用 PATH', 'Use PATH')}</Button>}
          <Button onClick={() => { void perform('probe', async () => {
            setProbe(await client.post<FeishuProbe>(PROBE, cliPath ? { larkCliPath: cliPath } : {}))
          }) }}>{t('检测连接', 'Check connection')}</Button>
        </div>
        {checked && <p role="status">
          {checked.version ?? '—'} · {checked.eventConsume ? t('支持事件监听', 'Event listening supported') : t('缺少事件监听命令', 'Event command unavailable')} ·{' '}
          {checked.authenticated ? t('已配置本地授权；不代表远端已连通', 'Local authorization configured; remote connection not verified')
            : checked.reason === 'unapproved' ? t('请在系统选择框中重新确认此 CLI', 'Approve this CLI again in the system picker') : t('本地授权未就绪', 'Local authorization not ready')}
        </p>}
        <label>{t('接收人 open_id', 'Recipient open_id')}<input value={shown.feishu.userId} placeholder="ou_…" onChange={e => { feishu({ userId: e.target.value }) }} /></label>
        <h3>{t('应答人白名单', 'Allowed responders')}</h3>
        {shown.feishu.answerers.length === 0 && <p>{t('未添加额外应答人。', 'No additional responders.')}</p>}
        <ul>{shown.feishu.answerers.map(id => <li key={id}>{id}{' '}
          <Button onClick={() => { feishu({ answerers: shown.feishu.answerers.filter(item => item !== id) }) }}>{t('移除', 'Remove')}</Button>
        </li>)}</ul>
        <label>{t('新增应答人 open_id', 'Add responder open_id')}<input value={newAnswerer} onChange={e => { setNewAnswerer(e.target.value) }} /></label>
        <Button disabled={!openId(newAnswerer) || shown.feishu.answerers.includes(newAnswerer.trim())}
          onClick={() => { feishu({ answerers: [...shown.feishu.answerers, newAnswerer.trim()] }); setNewAnswerer('') }}>{t('添加应答人', 'Add responder')}</Button>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>{t('规则', 'Rules')}</legend>
        {shown.rules.length === 0 && <p>{t('尚无规则。', 'No rules yet.')}</p>}
        {shown.rules.map((rule, index) => <fieldset key={index}>
          <legend>{t('规则', 'Rule')} {index + 1}</legend>
          <label>{t('名称', 'Name')}<input value={rule.name} onChange={e => { editRule(index, { name: e.target.value }) }} /></label>
          <label><input type="checkbox" checked={rule.enabled} onChange={e => { editRule(index, { enabled: e.target.checked }) }} /> {t('启用规则', 'Enable rule')}</label>
          <label>{t('触发方式', 'Trigger')}<select value={'cron' in rule.when ? 'cron' : 'event'} onChange={e => {
            editRule(index, { when: e.target.value === 'cron' ? { cron: '0 9 * * *', timeZone: 'UTC' } : { source: 'app', type: '' } })
          }}><option value="cron">{t('定时', 'Schedule')}</option><option value="event">{t('事件', 'Event')}</option></select></label>
          {'cron' in rule.when ? <>
            <label>Cron<input value={rule.when.cron} onChange={e => {
              if ('cron' in rule.when) editRule(index, { when: { ...rule.when, cron: e.target.value } })
            }} /></label>
            <label>{t('IANA 时区', 'IANA time zone')}<input value={rule.when.timeZone} onChange={e => {
              if ('cron' in rule.when) editRule(index, { when: { ...rule.when, timeZone: e.target.value } })
            }} /></label>
          </> : <>
            <label>{t('事件来源', 'Event source')}<input value={rule.when.source} onChange={e => {
              if ('source' in rule.when) editRule(index, { when: { ...rule.when, source: e.target.value } })
            }} /></label>
            <label>{t('事件类型', 'Event type')}<input value={rule.when.type} onChange={e => {
              if ('source' in rule.when) editRule(index, { when: { ...rule.when, type: e.target.value } })
            }} /></label>
          </>}
          <label>{t('提示词', 'Prompt')}<textarea value={rule.prompt} onChange={e => { editRule(index, { prompt: e.target.value }) }} /></label>
          <Button onClick={() => { update({ rules: shown.rules.filter((_, i) => i !== index) }) }}>{t('删除规则', 'Remove rule')}</Button>
        </fieldset>)}
        <Button onClick={() => { update({ rules: [...shown.rules, { name: '', enabled: false, prompt: '', when: { cron: '0 9 * * *', timeZone: 'UTC' } }] }) }}>{t('添加规则', 'Add rule')}</Button>
      </fieldset>
      <div className="tzs-desktop-feature-actions">
        <Button disabled={disabled || draft === undefined || invalid} onClick={() => {
          if (draft !== undefined) void perform('save', async () => {
            const saved = await client.put<AutoloopSettingsView>(CONFIG, draft)
            setLive(saved); setDraft(undefined); setProbe(undefined)
          })
        }}>{t('保存设置', 'Save settings')}</Button>
        {draft !== undefined && <Button disabled={busy} onClick={() => { setDraft(undefined); setProbe(undefined) }}>{t('放弃更改', 'Discard changes')}</Button>}
      </div>
    </>}
  </section>
}
