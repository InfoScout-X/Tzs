// reuse-exempt: Move the legacy model-account controls into the installed desktop settings seat.
import React, { useEffect, useMemo, useState } from 'react'
import { Button, SegmentedControl } from '@tzs/client-ui-primitives'
import { encode } from 'uqr'
import type { PluginSummary, TzsHostClient } from '../api/host-client.ts'

type AccountClient = Pick<TzsHostClient, 'get' | 'post'>
type AccountPanelProps = {
  readonly client: AccountClient
  readonly zh: boolean
  readonly onCatalogChanged: () => void
}

function QrCode({ url, label }: { readonly url: string; readonly label: string }): React.ReactElement {
  const { size, path } = useMemo(() => {
    const qr = encode(url, { ecc: 'M', border: 2 })
    const path = qr.data.flatMap((row, y) => row.flatMap((pixel, x) =>
      pixel ? [`M${String(x)},${String(y)}h1v1h-1z`] : [])).join('')
    return { size: qr.size, path }
  }, [url])
  return <svg width={172} height={172} viewBox={`0 0 ${String(size)} ${String(size)}`} shapeRendering="crispEdges"
    style={{ background: '#fff' }} role="img" aria-label={label}>
    <path d={path} fill="#111" />
  </svg>
}

function WorkBuddyAccounts({ client, zh, onCatalogChanged }: AccountPanelProps): React.ReactElement {
  const [region, setRegion] = useState<'cn' | 'global'>('cn')
  const [session, setSession] = useState<{ readonly state: string; readonly authUrl: string }>()
  const [notice, setNotice] = useState<'startFailed' | 'pending' | 'authenticated' | 'failed'>()
  const [busy, setBusy] = useState(false)
  const start = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setSession(undefined)
    try {
      const next = await client.post<{ readonly state: string; readonly authUrl: string }>(
        '/api/v1/llm/workbuddy/oauth/start', { region },
      )
      const url = new URL(next.authUrl)
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || next.state.length === 0 || next.authUrl.length > 2048) {
        throw new Error('Invalid sign-in response')
      }
      setSession(next)
      setNotice('pending')
    } catch {
      setNotice('startFailed')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (session === undefined) return
    let canceled = false
    let running = false
    const timer = setInterval(() => {
      if (running) return
      running = true
      void client.get<{ readonly done: boolean; readonly status: string }>(
        `/api/v1/llm/workbuddy/oauth/${encodeURIComponent(session.state)}`,
      ).then(reply => {
        if (canceled || !reply.done) return
        clearInterval(timer)
        setSession(undefined)
        if (reply.status === 'authenticated') {
          setNotice('authenticated')
          onCatalogChanged()
        } else {
          setNotice('failed')
        }
      }, () => {
        if (canceled) return
        clearInterval(timer)
        setSession(undefined)
        setNotice('failed')
      }).finally(() => { running = false })
    }, 2000)
    return () => {
      canceled = true
      clearInterval(timer)
    }
  }, [client, onCatalogChanged, session])

  const messages = {
    startFailed: zh ? '无法启动登录，请检查 WorkBuddy 连接后重试。' : 'Could not start sign-in. Check the WorkBuddy connection and retry.',
    pending: zh ? '请扫描二维码确认登录。' : 'Scan the QR code to confirm sign-in.',
    authenticated: zh ? '登录成功，已刷新模型目录。' : 'Signed in. Model catalog refreshed.',
    failed: zh ? '登录未完成，请重新生成二维码。' : 'Sign-in was not completed. Generate a new QR code to retry.',
  }
  return <section className="tzs-settings-card" aria-label={zh ? 'WorkBuddy 账号' : 'WorkBuddy accounts'}>
    <strong>{zh ? 'WorkBuddy 扫码登录' : 'WorkBuddy QR sign-in'}</strong>
    <SegmentedControl label={zh ? 'WorkBuddy 区域' : 'WorkBuddy region'} value={region}
      onChange={value => { setRegion(value); setSession(undefined); setNotice(undefined) }}
      options={[{ value: 'cn', label: zh ? '国内版' : 'CN' }, { value: 'global', label: zh ? '国际版' : 'Global' }]} />
    <Button variant="primary" size="sm" disabled={busy} onClick={() => void start()}>
      {zh ? '生成登录二维码' : 'Generate QR'}
    </Button>
    {notice !== undefined && <p role="status">{messages[notice]}</p>}
    {session !== undefined && <>
      <QrCode url={session.authUrl} label={zh ? 'WorkBuddy 登录二维码' : 'WorkBuddy login QR code'} />
      {window.tzsShell?.openExternal !== undefined && <Button size="sm"
        onClick={() => { void window.tzsShell?.openExternal(session.authUrl) }}>
        {zh ? '在浏览器打开登录页' : 'Open sign-in page in browser'}
      </Button>}
    </>}
  </section>
}

type Channel = 'qoder' | 'qodercn' | 'trae' | 'zcode'
const channels: readonly Channel[] = ['qoder', 'qodercn', 'trae', 'zcode']

function OurFreeModelAccounts({ client, zh, onCatalogChanged }: AccountPanelProps): React.ReactElement {
  const [provider, setProvider] = useState<Channel>('qoder')
  const [id, setId] = useState('')
  const [nickname, setNickname] = useState('')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<'saved' | 'failed'>()
  async function save(): Promise<void> {
    if (busy || id.trim() === '' || secret.trim() === '') return
    setBusy(true)
    setNotice(undefined)
    try {
      await client.post('/api/v1/llm/channel-pack/accounts', {
        id: id.trim(), provider,
        ...(nickname.trim() === '' ? {} : { nickname: nickname.trim() }),
        credential: { token: secret.trim(), apiKey: secret.trim() },
      })
      setId('')
      setNickname('')
      setSecret('')
      setNotice('saved')
      onCatalogChanged()
    } catch {
      setNotice('failed')
    } finally {
      setBusy(false)
    }
  }
  return <section className="tzs-settings-card" aria-label={zh ? 'Our Free Model 账号' : 'Our Free Model accounts'}>
    <strong>{zh ? 'Our Free Model / Channel-Pack 账号' : 'Our Free Model / Channel-Pack accounts'}</strong>
    <form className="tzs-settings-form-grid" onSubmit={event => { event.preventDefault(); void save() }}>
      <label>{zh ? '供应商' : 'Provider'}
        <select className="tzs-chip-select" value={provider} onChange={event => {
          const value = channels.find(channel => channel === event.target.value)
          if (value !== undefined) setProvider(value)
        }}>
          {channels.map(channel => <option key={channel} value={channel}>{channel}</option>)}
        </select>
      </label>
      <label>{zh ? '账号 ID' : 'Account ID'}
        <input className="tzs-settings-input" value={id} onChange={event => setId(event.target.value)} required />
      </label>
      <label>{zh ? '备注（可选）' : 'Nickname (optional)'}
        <input className="tzs-settings-input" value={nickname} onChange={event => setNickname(event.target.value)} />
      </label>
      <label>{zh ? '凭据 Token / API Key' : 'Token / API Key'}
        <input className="tzs-settings-input" type="password" autoComplete="off" value={secret}
          onChange={event => setSecret(event.target.value)} required />
      </label>
      <Button type="submit" variant="primary" size="sm" disabled={busy || id.trim() === '' || secret.trim() === ''}>
        {zh ? '保存账号到凭据库' : 'Save account'}
      </Button>
    </form>
    {notice !== undefined && <p role="status">{notice === 'saved'
      ? zh ? '账号已保存。' : 'Account saved.'
      : zh ? '保存失败，请检查设置后重试。' : 'Could not save account. Check the settings and retry.'}</p>}
  </section>
}

export function ModelPluginAccounts({ plugins, ...props }: AccountPanelProps & {
  readonly plugins: readonly PluginSummary[]
}): React.ReactElement {
  const active = (id: string): boolean => plugins.some(plugin => plugin.id === id && plugin.kind === 'bundled' &&
    plugin.installed !== false && plugin.enabled && plugin.hostLoaded === true && plugin.state === 'active')
  return <>
    {active('llm-workbuddy') && <WorkBuddyAccounts {...props} />}
    {active('llm-our-free-model') && <OurFreeModelAccounts {...props} />}
  </>
}
