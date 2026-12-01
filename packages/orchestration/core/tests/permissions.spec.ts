import { describe, expect, it } from 'vitest'
import { adjudicate, trimSurface, type PermissionLayers } from '../src/permissions.ts'

const allowAll: PermissionLayers = { managed: { shell: 'allow' }, user: { shell: 'allow' }, workspace: { shell: 'allow' } }

describe('adjudicate', () => {
  it('runs a tool every speaking layer allows', () => {
    expect(adjudicate('shell', allowAll)).toStrictEqual({ verdict: 'allow', decidedBy: 'managed' })
  })

  it('runs a tool no layer mentions', () => {
    // Registration is the permission: a tool nobody wrote a rule about is not "unadjudicated",
    // it is one the installation chose to expose.
    expect(adjudicate('read', {})).toStrictEqual({ verdict: 'allow', decidedBy: undefined })
  })

  it('lets a deny win outright, whatever the lower layers say', () => {
    // The whole point of a managed layer: it cannot be talked out of by the layers below.
    expect(adjudicate('shell', { managed: { shell: 'deny' }, user: { shell: 'allow' }, workspace: { shell: 'allow' } }))
      .toStrictEqual({ verdict: 'deny', decidedBy: 'managed' })
  })

  it('lets a workspace deny win over a user allow', () => {
    expect(adjudicate('shell', { user: { shell: 'allow' }, workspace: { shell: 'deny' } }))
      .toStrictEqual({ verdict: 'deny', decidedBy: 'workspace' })
  })

  it('asks when a layer asks, even if another allows', () => {
    // A layer that wants a person to look cannot be overruled by one that does not.
    expect(adjudicate('shell', { user: { shell: 'allow' }, workspace: { shell: 'ask' } }))
      .toStrictEqual({ verdict: 'ask', decidedBy: 'workspace' })
    expect(adjudicate('shell', { user: { shell: 'ask' }, workspace: { shell: 'allow' } }))
      .toStrictEqual({ verdict: 'ask', decidedBy: 'user' })
  })

  it('names the highest layer that asked when several do', () => {
    // `§9.1.2` lists the layers in priority order; a person debugging a prompt wants to know
    // which one to go and change.
    expect(adjudicate('shell', { managed: { shell: 'ask' }, workspace: { shell: 'ask' } }))
      .toStrictEqual({ verdict: 'ask', decidedBy: 'managed' })
  })

  it('treats a silent layer as saying nothing, not as allowing', () => {
    // If silence meant allow, a workspace that mentions one tool would implicitly re-allow every
    // tool the user denied.
    expect(adjudicate('shell', { user: { shell: 'deny' }, workspace: { read: 'allow' } }))
      .toStrictEqual({ verdict: 'deny', decidedBy: 'user' })
  })

  it('does not let one tool rule spill onto another', () => {
    expect(adjudicate('read', { user: { shell: 'deny' } })).toStrictEqual({ verdict: 'allow', decidedBy: undefined })
  })
})

describe('trimSurface', () => {
  const registered = ['read', 'write', 'shell', 'mcp__github'] as const

  it('leaves the surface alone when the preset does not trim', () => {
    expect(trimSurface(registered, undefined)).toStrictEqual([...registered])
  })

  it('removes every tool the preset omits', () => {
    expect(trimSurface(registered, ['read', 'shell'])).toStrictEqual(['read', 'shell'])
  })

  it('keeps the registration order rather than the preset order', () => {
    // The surface is what the model sees in its tool section; ordering it by a config file would
    // make the prompt change whenever the preset was rewritten.
    expect(trimSurface(registered, ['shell', 'read'])).toStrictEqual(['read', 'shell'])
  })

  it('yields an empty surface when the preset allows nothing', () => {
    expect(trimSurface(registered, [])).toStrictEqual([])
  })

  it('ignores a preset that names tools the installation does not have', () => {
    expect(trimSurface(registered, ['read', 'ghost'])).toStrictEqual(['read'])
  })

  it('does not mutate its arguments', () => {
    const surface = [...registered]
    trimSurface(surface, ['read'])
    expect(surface).toStrictEqual([...registered])
  })
})
