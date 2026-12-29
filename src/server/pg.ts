import pg from 'pg'
import type { Db, Sql } from '../db.ts'

const types = {
  getTypeParser: ((oid: number, format: 'text') => (oid === 20 ? BigInt : pg.types.getTypeParser(oid, format))) as typeof pg.types.getTypeParser,
}

export function postgresDb(url: string): Db & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 10, types })
  pool.on('error', e => console.error('database connection lost', e.message))
  return {
    q: async (text, params) => (await pool.query(text, params as unknown[])).rows as never,
    async tx(work) {
      const c = await pool.connect()
      let broken: Error | undefined
      const q: Sql = async (text, params) => (await c.query(text, params as unknown[])).rows as never
      try {
        await c.query('begin')
        const out = await work(q)
        await c.query('commit')
        return out
      } catch (e) {
        await c.query('rollback').catch(err => { broken = err })
        throw e
      } finally {
        c.release(broken)
      }
    },
    script: async sql => { await pool.query(sql) },
    close: () => pool.end(),
  }
}
