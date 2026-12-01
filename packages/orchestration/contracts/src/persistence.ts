/**
 * The persistence boundary: reads and writes that validate the `value` JSON against its
 * record schema.
 *
 * The store keeps indexed fields in columns and everything else in one `value` column. SQL
 * constraints cover the columns; nothing checks the JSON. A row written by an older build,
 * a hand edit, or a bug that dropped a field would otherwise enter the domain as an object
 * whose shape nobody verified — and the failure would surface later, somewhere unrelated.
 * These helpers move that failure to the boundary, where the row and the table are known.
 * @module @tzs/contracts/persistence
 */

import type { Store, SqlValue } from '@tzs/orchestration-store'
import type { z } from 'zod'
import { parseRecord } from './records.ts'

/**
 * Read one row's `value` and validate it.
 * @param store - open store; caller owns its lifetime.
 * @param schema - record schema for the table.
 * @param table - table name, used when reporting a bad row.
 * @param sql - statement selecting at least a `value` column and the row's identity.
 * @param parameters - values bound positionally.
 * @returns the validated record, or undefined when no row matched.
 * @throws RecordError when the stored JSON does not match the schema.
 */
export function selectOne<T>(
  store: Store,
  schema: z.ZodType<T>,
  table: string,
  sql: string,
  ...parameters: SqlValue[]
): T | undefined {
  const row = store.one<{ value: string }>(sql, ...parameters)
  return row === undefined ? undefined : parseRecord(schema, table, JSON.parse(row.value))
}

/**
 * Read many rows and validate each.
 * @param store - open store; caller owns its lifetime.
 * @param schema - record schema for the table.
 * @param table - table name, used when reporting a bad row.
 * @param sql - statement selecting a `value` column.
 * @param parameters - values bound positionally.
 * @returns one validated record per row, in the statement's order.
 * @throws RecordError when any stored row does not match the schema, naming the table —
 * a caller reading a page wants to know which table's row is stale, not just the index.
 */
export function selectMany<T>(
  store: Store,
  schema: z.ZodType<T>,
  table: string,
  sql: string,
  ...parameters: SqlValue[]
): T[] {
  return store
    .all<{ value: string }>(sql, ...parameters)
    .map(row => parseRecord(schema, table, JSON.parse(row.value)))
}

/**
 * Validate a record and render it for the `value` column.
 *
 * Writing through this is not redundant with reading through it: a bug that produces an
 * invalid record is caught at the write that caused it, instead of at some later read where
 * the causing code is no longer on the stack.
 * @param schema - record schema for the table.
 * @param table - table name, used when reporting an invalid record.
 * @param record - candidate record.
 * @returns JSON text for the `value` column.
 * @throws RecordError when the record does not match the schema.
 */
export function valueColumn<T>(schema: z.ZodType<T>, table: string, record: unknown): string {
  return JSON.stringify(parseRecord(schema, table, record))
}
