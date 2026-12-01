import type { SessionRepo } from '@tzs/plugin-api'

/**
 * The repository the session runs in: a GitHub remote over ssh.
 */
export const REPO: SessionRepo = {
  root: '/work',
  remote: 'git@github.com:tzss/tzs-code.git',
  internal: false,
  name: null,
}
