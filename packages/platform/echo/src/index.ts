/**
 * Minimal service plugin used by M0 to prove the boot path end to end: a
 * `cordis.yml` row loads this module, the Loader applies it, and the service
 * registers through `ctx.effect` so disposal is observable.
 *
 * It also carries one `volatile` config field, because the M0 acceptance
 * criteria require a live config commit that does not restart the plugin.
 * @module @tzs/echo
 */

import { Service, type Context, type Volatile } from '@tzs/cordis'
import Schema from '@tzs/schemastery'

declare module '@tzs/cordis' {
  interface Context {
    /** Registered `echo` service; absent when the plugin is not composed. */
    echo: EchoService
  }
}

/** One received message, retained so a caller can assert delivery order. */
export interface EchoRecord {
  /** The message text as received. */
  readonly text: string
  /** Monotonic sequence number for this plugin instance. */
  readonly seq: number
}

/** Configuration of the echo plugin; `label` is volatile so it commits without a restart. */
export interface Config {
  /** Prefix applied to every recorded message; live-committed. */
  label: Volatile<string>
  /** Maximum retained records; plugin-level, so changing it restarts the plugin. */
  capacity: number
}

/** The `echo` service. */
export class EchoService extends Service {
  // A class plugin's schema must be the static `Config`: the registry passes
  // `plugin.Config` to the fiber, so a module-level export is invisible here.
  static Config = Schema.object({
    label: Schema.string().default('echo').volatile(),
    capacity: Schema.natural().min(1).default(16),
  })

  private readonly records: EchoRecord[] = []
  private seq = 0

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'echo')
    this.ctx.effect(() => () => {
      this.records.length = 0
    }, 'echo: clear records')
  }

  /** Current live label, read from the volatile reference on every call. */
  get label(): string {
    return this.config.label.get()
  }

  /**
   * Record one message.
   * @param text - message body.
   * @returns the record appended, oldest dropped past capacity.
   */
  send(text: string): EchoRecord {
    const record: EchoRecord = { text: `${this.config.label.get()}: ${text}`, seq: this.seq++ }
    this.records.push(record)
    while (this.records.length > this.config.capacity) this.records.shift()
    return record
  }

  /** Snapshot of retained records, oldest first. */
  get received(): readonly EchoRecord[] {
    return [...this.records]
  }
}

export default EchoService
