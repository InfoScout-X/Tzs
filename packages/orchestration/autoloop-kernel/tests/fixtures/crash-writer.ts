import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { AutoloopKernel, type AutoloopRule } from '../../src/index.ts'

const dir = process.argv[2]
if (dir === undefined) throw new Error('A temporary state directory is required')
const rules: AutoloopRule[] = [{ name: 'write', agent: 'worker', prompt: 'Work.', when: { source: 'app', type: 'work' } }]
const db = new DatabaseSync(join(dir, 'autoloop.sqlite'))
let trap = false
const prepare = db.prepare.bind(db)
db.prepare = sql => {
  const stmt = prepare(sql)
  if (sql.startsWith('INSERT INTO event_log')) {
    const run = stmt.run.bind(stmt)
    Object.defineProperty(stmt, 'run', {
      value: (...params: SQLInputValue[]) => {
        const result = run(...params)
        if (trap) {
          writeSync(1, 'append-before-commit\n')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
          throw new Error('The parent did not kill the crash fixture')
        }
        return result
      },
    })
  }
  return stmt
}
const kernel = new AutoloopKernel(dir, { database: db, rules })
kernel.ingest({ source: 'app', type: 'work', key: 'committed' })
trap = true
kernel.ingest({ source: 'app', type: 'work', key: 'interrupted' })
