// reuse-exempt: Verifies authorization precedes parsing or dispatch of Autoloop settings routes.
import { expect, it, vi } from 'vitest'
import { routeV03, type V03ManagementPort } from '../src/v03-routes.ts'

it.each([
  ['GET', ['autoloop', 'config']],
  ['PUT', ['autoloop', 'config']],
  ['POST', ['autoloop', 'feishu', 'probe']],
] as const)('gates %s settings behind the existing root/admin checks', async (method, segments) => {
  const input = vi.fn(async () => ({}))
  const call = vi.fn(async () => ({ invoked: true }))
  const port = { autoloop: { settings: { get: call, put: call, probe: call } } } as unknown as V03ManagementPort
  const request = { method, segments, query: new URLSearchParams(), traceId: 'test-trace' }
  await expect(routeV03({ ...request, principal: 'worker' }, port, input)).rejects.toMatchObject({ code: 'unauthorized' })
  expect(input).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
  await expect(routeV03({ ...request, principal: 'admin' }, port, input)).resolves.toMatchObject({ status: 200 })
  await expect(routeV03({ ...request, principal: 'root_user' }, port, input)).resolves.toMatchObject({ status: 200 })
  expect(call).toHaveBeenCalledTimes(2)
})
