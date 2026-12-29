import dataUrl from '../node_modules/@electric-sql/pglite/dist/pglite.data?url'
import wasmUrl from '../node_modules/@electric-sql/pglite/dist/pglite.wasm?url'
import { createApi } from '../src/api.ts'
import type { Actor, App, Role } from '../src/app.ts'
import { normalizeAddress } from '../src/core/address.ts'
import { totpAt, totpStep } from '../src/core/crypto.ts'
import { migrate } from '../src/db.ts'
import { pgliteDb } from '../src/db-pglite.ts'
import { simulatedPartner, type Outage } from '../src/partner/simulated.ts'
import { listScreening } from '../src/screening/index.ts'
import * as auth from '../src/services/auth.ts'
import { approveBatch, createBatch, getBatch, readAccruals, submitBatch } from '../src/services/batches.ts'
import { recordDeposit, reconcile } from '../src/services/money.ts'
import { dispatch, syncOpen } from '../src/services/payouts.ts'
import { confirmWallet, createRecipient, submitWallet } from '../src/services/recipients.ts'
import { setToken, useHandler } from './backend.ts'

const M = 1_000_000n
/** Invented addresses: nobody has their keys, and nothing is ever sent to a blockchain. */
function evm(n: number): string {
  let x = n * 2654435761 >>> 0, s = '0x'
  while (s.length < 42) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; s += (x >>> 28).toString(16) }
  return normalizeAddress('base', s)
}
const PEOPLE: [string, string, string, string, number | null][] = [
  ['A-101', 'Marta Zielińska', 'marta@traffic.example', 'PL', 1], ['A-102', 'João Pires', 'joao@clicks.example', 'PT', 2],
  ['A-103', 'Priya Nair', 'priya@reviews.example', 'IN', 3], ['A-104', 'Tomás Herrera', 'tomas@media.example', 'MX', 4],
  ['A-105', 'Lena Vogt', 'lena@apps.example', 'DE', 5], ['A-106', 'Dmytro Bondar', 'dmytro@leads.example', 'UA', 6],
  ['A-107', 'Ayşe Demir', 'ayse@coupons.example', 'TR', 7], ['A-108', 'Kofi Mensah', 'kofi@blog.example', 'GH', 8],
  ['A-109', 'Hugo Laurent', 'hugo@social.example', 'FR', 9], ['A-110', 'Nina Berg', 'nina@video.example', 'NO', 9],
  ['A-111', 'Pavel Novák', 'pavel@seo.example', 'CZ', 11], ['A-112', 'Sofia Rossi', 'sofia@mail.example', 'IT', null],
]
const OUT_OF_REACH = 4, SANCTIONED = 11

export const EXAMPLE = `recipient_id,amount,reference,note
A-101,840.00,DEC-101,December
A-102,1215.50,DEC-102,December
A-103,96.25,DEC-103,December
A-104,430.00,DEC-104,December
A-105,2310.75,DEC-105,December
A-106,"1,120.00",DEC-106,December
A-107,65.40,DEC-107,December
A-108,318.00,DEC-108,December
A-199,75.00,DEC-199,December
A-101,840.00,DEC-101,December
`

export interface Demo {
  people: { role: Role; name: string }[]
  enter(role: Role): Promise<void>
  /** The code from the approver's phone. The clock moves on so that the next one is ready too. */
  code(): Promise<string>
  letters(): Promise<{ id: string; recipient: string; subject: string; body: string; created_at: Date }[]>
  setOutage(o: Outage): void
  addDay(): void
}

/** The database is about 16 MB unpacked, 5 MB on the wire. On a slow connection people have to see that it moves. */
async function databaseFiles(progress: (percent: number) => void) {
  const SIZE = 15_800_000
  let done = 0
  const load = async (url: string) => {
    const res = await fetch(url)
    if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status}`)
    const parts: Uint8Array<ArrayBuffer>[] = []
    for (const reader = res.body.getReader(); ;) {
      const { done: end, value } = await reader.read()
      if (end) return new Blob(parts)
      parts.push(value)
      done += value.length
      progress(Math.min(99, Math.floor(done / SIZE * 100)))
    }
  }
  const [wasm, fsBundle] = await Promise.all([load(wasmUrl), load(dataUrl)])
  return { fsBundle, pgliteWasmModule: await WebAssembly.compile(await wasm.arrayBuffer()) }
}

export async function startDemo(progress: (percent: number) => void): Promise<Demo> {
  const db = await pgliteDb(await databaseFiles(progress))
  await migrate(db)
  let offset = -7 * 86400_000
  const now = () => new Date(Date.now() + offset)
  const account = { customer: 'demo', wallet: 'demo' }
  const partner = await simulatedPartner(db, now, 2500)
  partner.undeliverable.add(evm(OUT_OF_REACH))
  const app: App = {
    db, now, partner, screening: listScreening([evm(SANCTIONED)]), baseUrl: location.href.split('#')[0], networks: ['base', 'solana'],
    fee: { fixed: M / 10n, bps: 0n }, key: crypto.getRandomValues(new Uint8Array(32)), passwordRounds: 1000, retryMs: 3000,
  }
  const secrets = {} as Record<Role, string>, emails = {} as Record<Role, string>, sessions = {} as Record<Role, string>
  const password = crypto.randomUUID()
  const token = (text: string) => /#\/[\w-]+\/([\w-]+)/.exec(text)![1]
  const letter = async (to: string, kind: string) => token((await db.q('select body from emails where recipient = $1 and body like $2 order by created_at desc', [to, `%#/${kind}/%`]))[0].body)
  const tick = () => { offset += 30_000 }

  const { orgId, setupLink } = await auth.createOrganization(app, {
    name: 'Halden Partner Network', email: 'ada@halden.example', admin: 'Ada Lind', ...account, kyb: 'approved',
    minPayout: 10n * M, maxPayout: 5000n * M, maxBatch: 50_000n * M, dailyLimit: 50_000n * M,
  })
  const actor = async (role: Role): Promise<Actor> => {
    const [u] = await db.q('select * from users where email = $1', [emails[role]])
    return { userId: u.id, orgId, name: u.name, roles: u.roles }
  }
  const activate = async (role: Role, email: string, link: string) => {
    emails[role] = email
    secrets[role] = (await auth.beginSetup(app, link)).secret
    await auth.finishSetup(app, link, password, await totpAt(secrets[role], totpStep(now())))
  }
  await activate('admin', 'ada@halden.example', token(setupLink))
  const people: Demo['people'] = [{ role: 'operator', name: 'Olena Moroz' }, { role: 'approver', name: 'Martin Falk' }, { role: 'accountant', name: 'Ines Duarte' }]
  for (const p of people) {
    const email = `${p.role}@halden.example`
    await auth.inviteUser(app, await actor('admin'), { email, name: p.name, roles: [p.role] })
    await activate(p.role, email, await letter(email, 'setup'))
  }
  people.push({ role: 'admin', name: 'Ada Lind' })

  const operator = await actor('operator'), approver = await actor('approver')
  await partner.deposit(account, 25_000n * M)
  await recordDeposit(app, await actor('accountant'), '25000', 'Funding, December')
  for (const [externalId, name, email, country, n] of PEOPLE) {
    await createRecipient(app, operator, { externalId, name, email, country })
    if (n === null) continue
    await submitWallet(app, await letter(email, 'wallet-form'), 'base', evm(n))
    await confirmWallet(app, await letter(email, 'wallet-confirm'))
  }
  const code = async () => { tick(); return totpAt(secrets.approver, totpStep(now())) }

  const file = (prefix: string, rows: [number, string][]) => readAccruals('recipient_id,amount,reference\n' + rows.map(([n, a]) => `A-${n},${a},${prefix}-${n}`).join('\n'))
  const first = await createBatch(app, operator, 'November', file('NOV', [[101, '760.00'], [102, '1180.25'], [103, '88.10'], [105, '1990.00'], [106, '940.00'], [107, '71.30'], [108, '260.00']]), { source: 'file' })
  await submitBatch(app, operator, first.id!)
  await approveBatch(app, approver, first.id!, (await getBatch(app, approver, first.id!)).content_hash, await code())
  for (let i = 0; i < 4; i++) { await dispatch(app); offset += 3000; await syncOpen(app) }
  await reconcile(app, orgId)

  offset = 0
  const [marta] = PEOPLE
  await db.q("update emails set sent_at = $1 where sent_at is null and body not like '%wallet-form%'", [now()])
  await submitWallet(app, await letter(marta[2], 'wallet-form'), 'base', evm(21))
  await confirmWallet(app, await letter(marta[2], 'wallet-confirm'))
  await createBatch(app, operator, 'Bonus, December', file('BONUS', [[101, '150.00'], [103, '40.00'], [109, '75.00'], [110, '75.00'], [111, '220.00'], [112, '60.00']]), { source: 'file' })
  await db.q('delete from emails where recipient <> $1 and sent_at is not null', ['sofia@mail.example'])

  const api = createApi(app)
  useHandler((path, init) => api.request(path, init))

  const job = async () => {
    try { await dispatch(app); await syncOpen(app) } catch (e) { console.error(e) }
    setTimeout(job, 700)
  }
  void job()

  return {
    people,
    async enter(role) {
      if (!sessions[role]) sessions[role] = (await auth.login(app, emails[role], password, await totpAt(secrets[role], totpStep(now())))).token
      setToken(sessions[role])
    },
    code,
    letters: () => db.q('select * from emails order by created_at desc, subject limit 40'),
    setOutage: o => { partner.outage = o },
    addDay: () => {
      offset += 86400_000
      for (const r of Object.keys(sessions) as Role[]) delete sessions[r]
    },
  }
}
