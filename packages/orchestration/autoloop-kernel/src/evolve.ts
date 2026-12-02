// 复用形态: F5 | 来源: agent-autoloop-main/kernel/evolve.ts:3-47 (MIT)
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { PROJECTIONS, type ProjectionChange } from './model.ts'

export function initialize(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
  db.exec('BEGIN IMMEDIATE')
  try {
    const version = db.prepare('PRAGMA user_version').get()?.['user_version']
    if (version !== 0 && version !== 1) throw new Error('Unsupported autoloop.sqlite schema')
    db.exec(`
      CREATE TABLE IF NOT EXISTS event_log (
        seq INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        command TEXT NOT NULL,
        changes TEXT NOT NULL CHECK (json_valid(changes))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS immutable_event_log_update BEFORE UPDATE ON event_log
        BEGIN SELECT RAISE(ABORT, 'event_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_event_log_delete BEFORE DELETE ON event_log
        BEGIN SELECT RAISE(ABORT, 'event_log is append-only'); END;
      ${PROJECTIONS.map(table => `CREATE TABLE IF NOT EXISTS ${table} (
        key TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data))
      ) STRICT;`).join('\n')}
      CREATE UNIQUE INDEX IF NOT EXISTS event_source_key ON events (json_extract(data,'$.source'), json_extract(data,'$.key'));
      CREATE INDEX IF NOT EXISTS runnable ON runs (json_extract(data,'$.state'), json_extract(data,'$.availableAt'));
      CREATE UNIQUE INDEX IF NOT EXISTS claimed_lane ON runs (json_extract(data,'$.rule'), json_extract(data,'$.lane'))
        WHERE json_extract(data,'$.state') = 'claimed';
      CREATE INDEX IF NOT EXISTS card_scope ON cards (json_extract(data,'$.rule'), json_extract(data,'$.lane'), json_extract(data,'$.state'));
      CREATE INDEX IF NOT EXISTS due_time ON due_index (json_extract(data,'$.at'));
      PRAGMA user_version = 1;
    `)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** All projection mutations, including log replay, use the same statements. */
export function projector(statement: (sql: string) => StatementSync) {
  return ({ table, key, row }: ProjectionChange): void => {
    if (!PROJECTIONS.includes(table)) throw new Error('Invalid autoloop projection in event log')
    if (row === null) {
      statement(`DELETE FROM ${table} WHERE key = ?`).run(key)
    } else {
      statement(`INSERT INTO ${table} (key, data) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET data = excluded.data`).run(key, JSON.stringify(row))
    }
  }
}
