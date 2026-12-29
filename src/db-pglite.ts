import { PGlite } from '@electric-sql/pglite'
import type { Db } from './db.ts'

export async function pgliteDb(): Promise<Db> {
  const pg = await PGlite.create({ parsers: { 20: (v: string) => BigInt(v) } })
  return {
    q: async (text, params) => (await pg.query(text, params)).rows as never,
    tx: work => pg.transaction(t => work(async (text, params) => (await t.query(text, params)).rows as never)) as never,
    script: async sql => { await pg.exec(sql) },
  }
}
