import { SCHEMA } from './schema.ts'

export type Sql = <T = any>(text: string, params?: unknown[]) => Promise<T[]>
/** PostgreSQL behind the smallest useful interface: node-postgres on the server, PGlite in tests and in the browser demo. */
export interface Db {
  q: Sql
  tx<T>(work: (q: Sql) => Promise<T>): Promise<T>
  script(sql: string): Promise<void>
}
export const migrate = (db: Db) => db.script(SCHEMA)

export const id = () => crypto.randomUUID() as string
export async function one<T = any>(rows: Promise<T[]>): Promise<T | undefined> {
  return (await rows)[0]
}
