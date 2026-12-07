// reuse-exempt: Exercise model-account visibility and lifecycle with synthetic desktop catalog entries.
// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { PluginSummary, TzsHostClient } from '../src/api/host-client.ts'
import { ModelPluginAccounts } from '../src/plugins/model-plugin-accounts.tsx'

function plugin(id: string, patch: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id, name: id, description: '', version: '0.0.0', kind: 'bundled', enabled: true, installed: true,
    state: 'active', hostLoaded: true, hasClientUi: false, ...patch,
  }
}

it('shows only the owned bundled account controls and stops polling when WorkBuddy is shadowed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  const post = vi.fn(async () => ({ state: 'synthetic', authUrl: 'https://example.invalid/qa' }))
  const get = vi.fn(async () => ({ done: false, status: 'pending' }))
  const client = { get, post } as unknown as Pick<TzsHostClient, 'get' | 'post'>
  const onCatalogChanged = vi.fn()
  try {
    await act(async () => root.render(<ModelPluginAccounts client={client} zh={false}
      onCatalogChanged={onCatalogChanged} plugins={[plugin('llm-workbuddy'), plugin('llm-our-free-model', { enabled: false })]} />))
    expect(element.textContent).toContain('WorkBuddy QR sign-in')
    expect(element.textContent).not.toContain('Channel-Pack accounts')
    const button = [...element.querySelectorAll('button')].find(node => node.textContent?.includes('Generate QR'))
    expect(button).toBeDefined()
    await act(async () => button?.click())
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/v1/llm/workbuddy/oauth/start', { region: 'cn' })
    expect(element.querySelector('svg[aria-label="WorkBuddy login QR code"]')).not.toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(get).toHaveBeenCalledExactlyOnceWith('/api/v1/llm/workbuddy/oauth/synthetic')

    await act(async () => root.render(<ModelPluginAccounts client={client} zh
      onCatalogChanged={onCatalogChanged} plugins={[
        plugin('llm-workbuddy', { hostLoaded: false, state: 'external-active' }), plugin('llm-our-free-model'),
      ]} />))
    expect(element.textContent).not.toContain('WorkBuddy')
    expect(element.textContent).toContain('保存账号到凭据库')
    expect(element.querySelector('input[type="password"]')).not.toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(get).toHaveBeenCalledOnce()
  } finally {
    await act(async () => root.unmount())
    element.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
