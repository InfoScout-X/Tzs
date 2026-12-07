// reuse-exempt: Connects bundled model-provider schemas to the existing desktop settings RPC and credential references.
import { join, resolve } from 'node:path'
import { readExternalPluginConfig } from '@tzs/config-editor'
import type { Context } from '@tzs/cordis'
import type {} from '@tzs/credentials'
import Schema from '@tzs/schemastery'

const BYOK_NAMESPACE = 'llm-provider-byok'

export interface ModelPluginSettingsDescriptor {
  readonly settingsNs: string
  readonly parseProviderSettings: (input: unknown) => unknown
}

type ReloadProvider = (ns: string, config?: Record<string, unknown>) => Promise<void>

function validated(descriptor: ModelPluginSettingsDescriptor, config: unknown): void {
  try {
    descriptor.parseProviderSettings(config)
  } catch {
    // Validation or adapter errors must not quote data entered in a form.
    throw new Error('Invalid model plugin settings')
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid model plugin settings')
  }
  return value as Record<string, unknown>
}

function configSchema(descriptor: ModelPluginSettingsDescriptor) {
  const defaults = record(descriptor.parseProviderSettings(undefined))
  // The schema projects live fields; the provider's parser owns strict
  // validation, including rejection of unknown fields in BYOK endpoints.
  if (Object.hasOwn(defaults, 'endpoints')) {
    return Schema.object({ endpoints: Schema.array(Schema.any<unknown>()).default([]).volatile() })
  }
  if (typeof defaults['baseUrl'] === 'string') {
    return Schema.object({ baseUrl: Schema.string().default(defaults['baseUrl']).volatile() })
  }
  throw new Error('Unsupported model plugin settings form')
}

export function createModelPluginSettings(stateDir: string) {
  const profileDir = join(resolve(stateDir), 'profiles', 'desktop')

  async function read(ns: string): Promise<Record<string, unknown> | undefined> {
    try {
      return await readExternalPluginConfig(profileDir, ns)
    } catch {
      throw new Error('Could not read desktop model plugin settings')
    }
  }

  async function mount(ctx: Context, descriptors: readonly ModelPluginSettingsDescriptor[], onChange: ReloadProvider): Promise<void> {
    for (const descriptor of descriptors) {
      const ns = descriptor.settingsNs
      let config: Record<string, unknown>
      try {
        config = await read(ns) ?? {}
        validated(descriptor, config)
      } catch {
        // Do not republish malformed stored settings or prevent unrelated
        // settings, sessions, and providers from loading.
        ctx.logger.warn('Model plugin settings unavailable: %s', ns)
        continue
      }
      const fiber = await ctx.plugin({
        name: ns,
        Config: configSchema(descriptor),
        apply() {},
      }, config)
      ctx.configEditor.adopt({
        id: ns,
        options: { id: ns, name: ns, config },
        fiber,
        parent: { tree: { ctx: fiber.ctx } },
      } as Parameters<Context['configEditor']['adopt']>[0], {
        validate: next => validated(descriptor, next),
        async apply(next) {
          try {
            await onChange(ns, next)
          } catch {
            throw new Error('Could not reload model plugin settings')
          }
        },
      })
      ctx.effect(() => ctx.settings.configure({ auto: false }, fiber), `bundled model settings: ${ns}`)
    }
    if (descriptors.some(descriptor => descriptor.settingsNs === BYOK_NAMESPACE)) watchCredentials(ctx, onChange)
  }

  // Credential storage belongs to the LLM root, which is separate from the
  // desktop RPC/configuration tree. Observe its committed event on both trees:
  // cross-root calls may dispatch from the recipient through Cordis tracing.
  function watchCredentials(ctx: Context, onChange: ReloadProvider): void {
    ctx.on('credentials/reference-updated', async (ref) => {
      if (ref !== 'OPENAI_API_KEY' && ref !== 'ANTHROPIC_API_KEY' && !/^TZS_BYOK_[A-Z0-9_]+_API_KEY$/.test(ref)) return
      try {
        await onChange(BYOK_NAMESPACE)
      } catch {
        throw new Error('Could not refresh BYOK provider credentials')
      }
    })
  }

  return { read, mount, watchCredentials }
}
