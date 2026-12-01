import type { RenderInput } from '@tzs/plugin-api'

/**
 * Where a row is drawn: a terminal or an app.
 */
export type RowSurface = RenderInput<
  'ToolUse' | 'ToolResult' | 'ToolGroup'
>['surface']
