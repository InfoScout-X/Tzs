// reuse-exempt: Desktop-specific HTTP adapter for the durable Schedule service.
import type { ScheduleItemView, ScheduleManagementPort } from '@tzs/api'
import { ApiError } from '@tzs/contracts'
import { ScheduleId, ScheduleInputError, type default as ScheduleService, type SchedulePatch, type ScheduleTargetRequest, type ScheduleTiming } from '@tzs/schedule'
import { SessionId } from '@tzs/session'
import { remoteErrorOf } from '@tzs/typert-protocol'

function invalid(field: string, message: string): never {
  throw new ApiError('invalid-params', message, { field })
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(field, 'Expected an object')
  return value as Record<string, unknown>
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(field, 'Expected a non-empty string')
  return value
}

function integer(query: URLSearchParams, field: string): number | undefined {
  const value = query.get(field)
  if (value === null) return undefined
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid(field, 'Expected a non-negative integer')
  return Number(value)
}

function timing(value: unknown): ScheduleTiming {
  const obj = object(value, 'timing')
  const kind = obj['kind']
  switch (kind) {
    case 'after': case 'at': case 'every': case 'daily': case 'weekly': case 'cron': case 'rrule':
      // The service validates both selector exclusivity and its complete payload.
      return obj as unknown as ScheduleTiming
    default: return invalid('timing', 'Unrecognized timing kind')
  }
}

function target(value: unknown): ScheduleTargetRequest {
  const input = object(value, 'target')
  const kind = input['kind']
  if (kind === 'session') return { kind, sessionId: SessionId(string(input['sessionId'], 'target.sessionId')) }
  if (kind !== 'new' && kind !== 'new_once') return invalid('target', 'Unrecognized target kind')
  if (input['create'] === undefined) return { kind }
  const create = object(input['create'], 'target.create')
  if (create['agentPreset'] !== undefined) invalid('target.create.agentPreset', 'Desktop schedules use the default agent preset')
  return { kind, create: {
    ...(create['cwd'] === undefined ? {} : { cwd: string(create['cwd'], 'target.create.cwd') }),
  } }
}

// The live service returns typed non-mutating refusals, not exceptions, for races
// and id misses. Preserve their distinctions on the HTTP transport.
async function response<T>(call: () => Promise<T>): Promise<T> {
  let result: T
  try {
    result = await call()
  } catch (error: unknown) {
    if (error instanceof ScheduleInputError) {
      throw new ApiError('invalid-params', error.message, { reason: error.code })
    }
    const remote = remoteErrorOf(error)
    if (remote?.code === 'schedule/input-invalid') {
      throw new ApiError('invalid-params', remote.message, remote.details)
    }
    if (remote?.code === 'schedule/target-archived') {
      throw new ApiError('conflict', remote.message, { reason: remote.code })
    }
    throw error
  }
  if (typeof result === 'object' && result !== null && 'code' in result) {
    if (result.code === 'run_cursor_not_found') invalid('cursor', 'Run cursor is no longer retained')
    if (result.code === 'schedule_not_found') throw new ApiError('not-found', 'Schedule not found', { reason: result.code })
    if (result.code === 'schedule_conflict' || result.code === 'schedule_execution_pending') {
      throw new ApiError('conflict', result.code === 'schedule_conflict' ? 'Schedule was updated; reload first' : 'Schedule execution pending',
        { reason: result.code })
    }
  }
  return result
}

function readTiming(body: Record<string, unknown>): ScheduleTiming {
  const { timing: typed, cron, runAt } = body
  if (Number(typed !== undefined) + Number(cron !== undefined) + Number(runAt !== undefined) !== 1) {
    return invalid('timing', 'Specify exactly one of timing, cron, or runAt')
  }
  if (typed !== undefined) return timing(typed)
  if (cron !== undefined) return { kind: 'cron', cron: {
    expression: string(cron, 'cron'), time_zone: body['timeZone'] === undefined ? 'UTC' : string(body['timeZone'], 'timeZone'),
  } }
  return { kind: 'at', at: string(runAt, 'runAt') }
}

export function desktopSchedulePort(
  service: () => ScheduleService,
  listLegacy: () => Promise<readonly ScheduleItemView[]>,
): ScheduleManagementPort {
  return {
    list: query => response(async () => {
      const value = query.get('active')
      if (value !== null && value !== 'true' && value !== 'false') invalid('active', 'Expected true or false')
      const limit = integer(query, 'limit')
      const offset = integer(query, 'offset')
      const result = await service().list({
        ...(value === null ? {} : { active: value === 'true' }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      })
      // The old HTTP rows never had an executor. Making them live during upgrade
      // would unexpectedly run old prompts. Keep the originals in RunStore and
      // show clearly why they are disabled until a human recreates them.
      if (value === 'true' || (offset ?? 0) > 0) return result
      const legacy = (await listLegacy()).slice(0, 500).map(row => ({
        id: row.scheduleId,
        title: row.name,
        migrationError: '旧版仅保存规则，未执行。请审核后重新创建任务。 / Legacy rule was never executed; review and recreate it.',
      }))
      return { ...result, invalidItems: [...(result.invalidItems ?? []), ...legacy] }
    }),
    create: raw => response(() => {
      const body = object(raw, 'body')
      if (body['target'] !== undefined && body['workspaceDir'] !== undefined) invalid('target', 'Specify target or workspaceDir, not both')
      const destination = body['target'] !== undefined ? target(body['target'])
        : body['workspaceDir'] === undefined ? undefined
          : { kind: 'new_once' as const, create: { cwd: string(body['workspaceDir'], 'workspaceDir') } }
      return service().create({
        title: string(body['title'] ?? body['name'], 'title'),
        prompt: string(body['prompt'], 'prompt'),
        timing: readTiming(body),
        ...(destination === undefined ? {} : { target: destination }),
      })
    }),
    action: (rawId, action, raw, query) => response(async () => {
      const id = ScheduleId(rawId)
      if (action === 'runs') {
        const limit = integer(query, 'limit')
        const cursor = query.get('cursor')
        return service().runs({ id, ...(limit === undefined ? {} : { limit }), ...(cursor === null ? {} : { cursor }) })
      }
      if (action === 'delete') return service().edit({ id, action: 'delete' })
      const body = raw === undefined ? {} : object(raw, 'body')
      const expected = body['expectedUpdatedAt']
      const revision = expected === undefined ? {} : { expectedUpdatedAt: expected === null ? null : string(expected, 'expectedUpdatedAt') }
      if (action === 'pause') return service().pause({ id, ...revision })
      if (action === 'resume') return service().resume({ id, ...revision })
      if (action === 'run-now') {
        const key = body['clientRequestId']
        return service().run({ id, ...(key === undefined ? {} : { clientRequestId: string(key, 'clientRequestId') }) })
      }
      const active = body['enabled'] ?? body['active']
      if (active !== undefined && typeof active !== 'boolean') invalid('enabled', 'Expected a boolean')
      const patch: SchedulePatch = {
        ...(body['title'] === undefined ? {} : { title: string(body['title'], 'title') }),
        ...(body['prompt'] === undefined ? {} : { prompt: string(body['prompt'], 'prompt') }),
        ...(body['timing'] === undefined ? {} : { timing: readTiming(body) }),
        ...(body['target'] === undefined ? {} : { target: target(body['target']) }),
        ...(active === undefined ? {} : { active }),
      }
      if (Object.keys(patch).length === 0) invalid('body', 'Expected at least one schedule field')
      return service().edit({ id, action: 'update', patch, ...revision })
    }),
  }
}
