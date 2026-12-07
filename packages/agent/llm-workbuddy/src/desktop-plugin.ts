// reuse-exempt: Compose the existing WorkBuddy pool, OAuth manager, and Cordis adapter.
import { join } from 'node:path'
import { createWorkBuddyPlugin } from './adapter.ts'
import { TokenRefresher, WorkBuddyOAuthFlow } from './auth.ts'
import { WorkBuddyAccountPool } from './pool.ts'

export function createDesktopWorkBuddyPlugin({ llmRootDir }: { readonly llmRootDir: string }) {
  const stateDir = join(llmRootDir, 'workbuddy')
  const cnPool = new WorkBuddyAccountPool({ region: 'cn', stateDir })
  const globalPool = new WorkBuddyAccountPool({ region: 'global', stateDir })
  return {
    cnPool,
    globalPool,
    oauthFlow: new WorkBuddyOAuthFlow({ pools: { cn: cnPool, global: globalPool } }),
    plugin: createWorkBuddyPlugin({ stateDir, cnPool, globalPool, tokenRefresher: new TokenRefresher() }),
  }
}

export const providerPlugin = {
  settingsNs: 'llm-workbuddy',
  activate: createDesktopWorkBuddyPlugin,
}
