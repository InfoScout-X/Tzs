// 复用形态: F5 | 来源: agent-autoloop-main/kernel/store.ts:6-49 (MIT)
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { initialize, projector } from './evolve.ts'
import { PROJECTIONS, type Projection, type ProjectionChange, type ProjectionRows, type Snapshot } from './model.ts'

class Reader {
  constructor(readonly statement: (sql: string) => StatementSync) {}

  get<K extends Projection>(table: K, id: string): ProjectionRows[K] | undefined {
    const row = this.statement(`SELECT data FROM ${table} WHERE key = ?`).get(id)
    return row === undefined ? undefined : JSON.parse(String(row['data'])) as ProjectionRows[K]
  }

  select<K extends Projection>(table: K, condition = '1', ...values: SQLInputValue[]): ProjectionRows[K][] {
    return this.statement(`SELECT data FROM ${table} WHERE ${condition} ORDER BY key`).all(...values)
      .map(row => JSON.parse(String(row['data'])) as ProjectionRows[K])
  }
}

export class Transaction extends Reader {
  readonly changes: ProjectionChange[] = []
  private counter = 0
  private readonly project: ReturnType<typeof projector>

  constructor(statement: Reader['statement'], private readonly seq: number) {
    super(statement)
    this.project = projector(statement)
  }

  id(): string {
    this.counter += 1
    return `${String(this.seq)}-${String(this.counter)}`
  }

  put<K extends Projection>(table: K, key: string, row: ProjectionRows[K] | null): void {
    const change = { table, key, row } as ProjectionChange
    this.project(change)
    this.changes.push(change)
  }
}

export class AutomationStore extends Reader {
  constructor(private readonly db: DatabaseSync) {
    const statements = new Map<string, StatementSync>()
    super(sql => {
      let statement = statements.get(sql)
      if (statement === undefined) {
        statement = db.prepare(sql)
        statements.set(sql, statement)
      }
      return statement
    })
    initialize(db)
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  write<T>(command: string, at: number, work: (tx: Transaction) => T): T {
    return this.transaction(() => {
      const seq = Number(this.statement('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM event_log').get()?.['seq'])
      const tx = new Transaction(this.statement, seq)
      const result = work(tx)
      if (tx.changes.length > 0) {
        this.statement('INSERT INTO event_log (seq, at, command, changes) VALUES (?, ?, ?, ?)')
          .run(seq, at, command, JSON.stringify(tx.changes))
      }
      return result
    })
  }

  rebuild(): void {
    this.transaction(() => {
      for (const table of PROJECTIONS) this.db.exec(`DELETE FROM ${table}`)
      const project = projector(this.statement)
      for (const row of this.statement('SELECT changes FROM event_log ORDER BY seq').iterate()) {
        const changes = JSON.parse(String(row['changes'])) as ProjectionChange[]
        for (const change of changes) project(change)
      }
    })
  }

  snapshot(): Snapshot {
    return this.transaction(() => Object.fromEntries(PROJECTIONS.map(table => [
      table,
      Object.fromEntries(this.statement(`SELECT key, data FROM ${table} ORDER BY key`).all()
        .map(row => [String(row['key']), JSON.parse(String(row['data'])) as ProjectionRows[typeof table]])),
    ])) as Snapshot)
  }

  close(): void {
    this.db.close()
  }
}
