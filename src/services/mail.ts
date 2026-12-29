import type { App } from '../app.ts'
import { id, type Sql } from '../db.ts'

/** Letters are written in the same transaction as the change they describe, and sent by a job afterwards. */
export async function mail(q: Sql, app: App, to: string, subject: string, body: string): Promise<void> {
  await q('insert into emails (id, recipient, subject, body, created_at) values ($1, $2, $3, $4, $5)', [id(), to, subject, body, app.now()])
}

export async function sendMail(app: App, send: (to: string, subject: string, body: string) => Promise<void>): Promise<void> {
  const rows = await app.db.q('select * from emails where sent_at is null and attempts < 10 order by created_at limit 50')
  for (const m of rows) {
    await app.db.q('update emails set attempts = attempts + 1 where id = $1', [m.id])
    try {
      await send(m.recipient, m.subject, m.body)
      // Letters carry private links, so the text is not kept after sending.
      await app.db.q("update emails set sent_at = $2, body = '' where id = $1", [m.id, app.now()])
    } catch (e) {
      console.error('letter not sent', m.id, (e as Error).message)
    }
  }
}
