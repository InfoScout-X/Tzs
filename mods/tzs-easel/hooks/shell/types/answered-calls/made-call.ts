import type { ToolCallInput } from '@tzs/plugin-api'

/**
 * What names a call, in the host's own fields, and what ends it.
 */
export type MadeCall = {
  tool_use_id: ToolCallInput['tool_use_id']
  agentId: ToolCallInput['agentId']
  signal: AbortSignal
}
