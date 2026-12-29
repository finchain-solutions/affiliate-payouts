import type { Db } from '../db.ts'
import { id, one } from '../db.ts'
import { PartnerDuplicate, type Account, type Partner, type Transfer, type TransferStatus } from './types.ts'

const DAY = 24 * 3600_000
export type Outage = 'none' | 'request_lost' | 'answer_lost'

/**
 * A stand-in for the licensed partner, for the demo and for local work. No blockchain, no money.
 * It keeps its own tables and behaves like the real thing where it matters: it forgets idempotency keys after a day,
 * loses requests or answers on demand, and returns some transfers.
 */
export interface Simulated extends Partner {
  outage: Outage
  /** Addresses that end in a return, and addresses the partner stops for a review. */
  undeliverable: Set<string>
  reviewed: Set<string>
  deposit(account: Account, amount: bigint): Promise<void>
}

export async function simulatedPartner(db: Db, now: () => Date, speed = 1500): Promise<Simulated> {
  await db.script(`
    create table if not exists sim_accounts (wallet text primary key, balance bigint not null);
    create table if not exists sim_transfers (
      id text primary key, wallet text not null, reference text not null, amount bigint not null, fee bigint not null,
      address text not null, created_at timestamptz not null, refunded boolean not null default false
    )`)

  function stage(t: any): [TransferStatus, string] {
    const age = (now().getTime() - t.created_at.getTime()) / speed
    if (age < 1) return ['accepted', 'funds_received']
    if (self.reviewed.has(t.address)) return ['review', 'in_review']
    if (age < 2) return ['sent', 'payment_submitted']
    if (!self.undeliverable.has(t.address)) return ['paid', 'payment_processed']
    return age < 4 ? ['returning', 'returned'] : ['returned', 'refunded']
  }
  async function view(t: any): Promise<Transfer> {
    const [status, partnerState] = stage(t)
    if (status === 'returned' && !t.refunded) {
      await db.tx(async q => {
        const [first] = await q('update sim_transfers set refunded = true where id = $1 and not refunded returning id', [t.id])
        if (first) await q('update sim_accounts set balance = balance + $2 where wallet = $1', [t.wallet, t.amount + t.fee])
      })
    }
    return {
      id: t.id, reference: t.reference, status, partnerState, amount: t.amount, fee: t.fee, address: t.address,
      txHash: status === 'paid' ? `simulated-${t.id.slice(0, 8)}` : null,
    }
  }
  const online = () => { if (self.outage === 'request_lost') throw new Error('The partner does not answer') }

  const self: Simulated = {
    name: 'Simulated partner', outage: 'none', undeliverable: new Set(), reviewed: new Set(),
    async deposit(account, amount) {
      await db.q('insert into sim_accounts values ($1, $2) on conflict (wallet) do update set balance = sim_accounts.balance + $2', [account.wallet, amount])
    },
    async send(account, r) {
      online()
      const row = await db.tx(async q => {
        const acc = await one(q('select balance from sim_accounts where wallet = $1 for update', [account.wallet]))
        const old = await one(q('select * from sim_transfers where reference = $1 order by created_at desc limit 1', [r.payoutId]))
        if (old && now().getTime() - old.created_at.getTime() < DAY) return old
        if (old) throw new PartnerDuplicate('The idempotency key has expired')
        if (!acc || acc.balance < r.amount + r.fee) throw new Error('Not enough funds at the partner')
        await q('update sim_accounts set balance = balance - $2 where wallet = $1', [account.wallet, r.amount + r.fee])
        return one(q('insert into sim_transfers values ($1, $2, $3, $4, $5, $6, $7) returning *',
          [id(), account.wallet, r.payoutId, r.amount, r.fee, r.address, now()]))
      })
      if (self.outage === 'answer_lost') throw new Error('The connection broke before the answer arrived')
      return view(row)
    },
    async get(transferId) {
      online()
      const t = await one(db.q('select * from sim_transfers where id = $1', [transferId]))
      if (!t) throw new Error('No such transfer')
      return view(t)
    },
    async list(account, since) {
      online()
      const rows = await db.q('select * from sim_transfers where wallet = $1 and created_at >= $2', [account.wallet, since])
      return Promise.all(rows.map(view))
    },
    async balance(account) {
      online()
      return (await one(db.q('select balance from sim_accounts where wallet = $1', [account.wallet])))?.balance ?? 0n
    },
    async verifyWebhook() { throw new Error('the simulated partner sends no webhooks') },
  }
  return self
}
