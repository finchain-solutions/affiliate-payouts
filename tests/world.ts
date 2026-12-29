import type { Actor, App, Role } from '../src/app.ts'
import { totpAt, totpStep } from '../src/core/crypto.ts'
import { migrate, type Db } from '../src/db.ts'
import { pgliteDb } from '../src/db-pglite.ts'
import type { Partner } from '../src/partner/types.ts'
import { simulatedPartner } from '../src/partner/simulated.ts'
import { listScreening } from '../src/screening/index.ts'
import * as auth from '../src/services/auth.ts'
import { approveBatch, createBatch, getBatch, submitBatch } from '../src/services/batches.ts'
import { recordDeposit } from '../src/services/money.ts'
import { confirmWallet, createRecipient, submitWallet } from '../src/services/recipients.ts'
import { dispatch, syncOpen } from '../src/services/payouts.ts'

export const m = (n: number) => BigInt(Math.round(n * 1e6))
export const evm = (n: number) => '0x' + (n + 0x1000).toString(16).padStart(40, '1')
const PASSWORD = 'correct horse battery'

/** TEST_DATABASE_URL switches the same tests to a real PostgreSQL server (used in CI). */
async function freshDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL
  if (!url) return pgliteDb()
  const { postgresDb } = await import('../src/server/pg.ts')
  const admin = postgresDb(url), name = `t_${crypto.randomUUID().replaceAll('-', '')}`
  await admin.script(`create database ${name}`)
  await admin.close()
  const target = new URL(url)
  target.pathname = `/${name}`
  return postgresDb(target.href)
}

export async function world(o: { partner?: Partner; deposit?: number } = {}) {
  let time = new Date('2027-03-01T09:00:00Z').getTime()
  const db = await freshDb()
  await migrate(db)
  const now = () => new Date(time)
  const sim = o.partner ? null : await simulatedPartner(db, now, 1000)
  const screening = listScreening([evm(900)], [evm(901)])
  const app: App = {
    db, now, screening, partner: o.partner ?? sim!, baseUrl: 'https://app.test/', networks: ['base', 'solana'],
    fee: { fixed: m(0.1), bps: 0n }, key: new Uint8Array(32).fill(7), passwordRounds: 1000,
  }
  const secrets = new Map<string, string>()
  const token = (text: string) => /#\/[\w-]+\/([\w-]+)/.exec(text)![1]
  const lastLetter = async (to: string) => (await db.q('select * from emails where recipient = $1 order by created_at desc, subject limit 5', [to]))
  const tokenFrom = async (to: string, kind: string) => {
    const rows = await db.q("select body from emails where recipient = $1 and body like $2", [to, `%#/${kind}/%`])
    return token(rows.at(-1)!.body)
  }
  async function activate(email: string, setupToken: string) {
    const { secret } = await auth.beginSetup(app, setupToken)
    secrets.set(email, secret)
    await auth.finishSetup(app, setupToken, PASSWORD, await totpAt(secret, totpStep(now())))
  }
  const { orgId, setupLink } = await auth.createOrganization(app, {
    name: 'Northwind Partners', email: 'admin@test.io', admin: 'Ada', customer: 'cust_1', wallet: 'wallet_1', kyb: 'approved',
    minPayout: m(10), maxPayout: m(5000), maxBatch: m(5_000_000), dailyLimit: m(5_000_000),
  })
  await activate('admin@test.io', token(setupLink))
  const actorOf = async (email: string): Promise<Actor> => {
    const [u] = await db.q('select * from users where email = $1', [email])
    return { userId: u.id, orgId: u.org_id, name: u.name, roles: u.roles }
  }
  const admin = await actorOf('admin@test.io')
  const person = async (name: string, ...roles: Role[]) => {
    const email = `${name.toLowerCase()}@test.io`
    await auth.inviteUser(app, admin, { email, name, roles })
    await activate(email, await tokenFrom(email, 'setup'))
    return actorOf(email)
  }
  const oleh = await person('Oleh', 'operator'), petra = await person('Petra', 'approver'), carl = await person('Carl', 'accountant')

  const w = {
    app, db, sim, screening, orgId, admin, oleh, petra, carl, tokenFrom, lastLetter, person, password: PASSWORD,
    advance: (ms: number) => { time += ms },
    code: async (email: string) => totpAt(secrets.get(email)!, totpStep(now())),
    async wallet(n: number, address: string, network = 'base') {
      await submitWallet(app, await w.tokenFrom(`r${n}@aff.io`, 'wallet-form'), network, address)
      return confirmWallet(app, await w.tokenFrom(`r${n}@aff.io`, 'wallet-confirm'))
    },
    async recipient(n: number, address: string | null = evm(n)) {
      await createRecipient(app, oleh, { externalId: `A${n}`, name: `Affiliate ${n}`, email: `r${n}@aff.io`, country: 'PL' })
      if (address) await w.wallet(n, address)
    },
    draft: async (rows: [number, number, string][], name = 'Week 9') =>
      (await createBatch(app, oleh, name, rows.map(([n, amount, reference], i) => ({ line: i + 2, recipient: `A${n}`, amount: String(amount), reference })), { source: 'file' })),
    async approve(batchId: string) {
      await submitBatch(app, oleh, batchId)
      time += 30_000
      await approveBatch(app, petra, batchId, (await getBatch(app, petra, batchId)).content_hash, await w.code('petra@test.io'))
    },
    async approved(rows: [number, number, string][], name?: string) {
      const b = await w.draft(rows, name)
      if (!b.id) throw new Error(JSON.stringify(b.errors))
      await w.approve(b.id)
      return b.id
    },
    /** Lets the queue and the partner work until nothing moves. */
    async run(rounds = 8) {
      for (let i = 0; i < rounds; i++) {
        await dispatch(app, 200)
        await syncOpen(app)
        time += 1500
      }
    },
    statuses: async () => Object.fromEntries((await db.q('select status, count(*)::int as n from payouts group by status')).map(r => [r.status, r.n])),
    payout: async (reference: string) => (await db.q('select * from payouts where reference = $1 order by created_at desc limit 1', [reference]))[0],
  }
  const deposit = o.deposit ?? 100_000
  if (deposit) {
    if (sim) await sim.deposit({ customer: 'cust_1', wallet: 'wallet_1' }, m(deposit))
    await recordDeposit(app, carl, String(deposit), 'dep-1')
  }
  return w
}
export type World = Awaited<ReturnType<typeof world>>
