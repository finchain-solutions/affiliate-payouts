import type { App } from '../app.ts'
import { sendMail } from '../services/mail.ts'
import { reconcile } from '../services/money.ts'
import { dispatch, processEvents, syncOpen } from '../services/payouts.ts'

/** Repeats a job with a pause between runs. One failure never stops the next run. */
function every(ms: number, name: string, job: () => Promise<unknown>): () => Promise<void> {
  let stopped = false, wake = () => {}
  const loop = (async () => {
    while (!stopped) {
      try { await job() } catch (e) { console.error(`job ${name}:`, (e as Error).message) }
      if (!stopped) await new Promise<void>(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r() } })
    }
  })()
  return async () => { stopped = true; wake(); await loop }
}

export function startJobs(app: App, o: { syncMs: number; send: (to: string, subject: string, body: string) => Promise<void> }): () => Promise<void> {
  const daily = async () => {
    const day = app.now().toISOString().slice(0, 10)
    const orgs = await app.db.q(`select id from organizations o where partner_wallet is not null
      and not exists (select 1 from reconciliations r where r.org_id = o.id and r.at >= $1)`, [new Date(day)])
    for (const o of orgs) await reconcile(app, o.id)
  }
  const jobs = [
    every(2_000, 'dispatch', () => dispatch(app)),
    every(2_000, 'events', () => processEvents(app)),
    every(o.syncMs, 'sync', () => syncOpen(app)),
    every(600_000, 'reconcile', daily),
    every(3_000, 'mail', () => sendMail(app, o.send)),
  ]
  return async () => { await Promise.all(jobs.map(stop => stop())) }
}
