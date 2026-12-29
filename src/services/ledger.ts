import type { App } from '../app.ts'
import { id, type Sql } from '../db.ts'

/**
 * Double entry, positive is debit.
 *   funding     money the network sent to the partner        commissions  what affiliates earned (an expense)
 *   partner     money we expect at the partner              owed         what is still owed to affiliates (a debt)
 *   in_transit  handed to the partner, not yet delivered     fees         cost of transfers
 */
export type Account = 'funding' | 'partner' | 'in_transit' | 'owed' | 'commissions' | 'fees'
export interface Entry {
  kind: 'deposit' | 'accrue' | 'send' | 'settle' | 'refund' | 'write_off'
  payoutId: string | null
  reference: string
  lines: Partial<Record<Account, bigint>>
}

export async function post(q: Sql, app: App, orgId: string, entries: Entry[]): Promise<void> {
  if (!entries.length) return
  const rows = entries.map(e => ({ id: id(), kind: e.kind, payout_id: e.payoutId, reference: e.reference, lines: e.lines }))
  const lines = rows.flatMap(r => Object.entries(r.lines).filter(([, v]) => v !== 0n).map(([account, amount]) => ({ journal_id: r.id, account, amount: String(amount) })))
  await q(`insert into journal (id, org_id, at, kind, payout_id, reference)
    select x.id, $2, $3, x.kind, x.payout_id, x.reference from jsonb_to_recordset($1::jsonb) as x(id uuid, kind text, payout_id uuid, reference text)`,
    [JSON.stringify(rows.map(({ lines: _, ...r }) => r)), orgId, app.now()])
  await q(`insert into postings select x.journal_id, x.account, x.amount from jsonb_to_recordset($1::jsonb) as x(journal_id uuid, account text, amount bigint)`, [JSON.stringify(lines)])
}

export async function balances(q: Sql, orgId: string): Promise<Record<Account, bigint>> {
  const out: Record<Account, bigint> = { funding: 0n, partner: 0n, in_transit: 0n, owed: 0n, commissions: 0n, fees: 0n }
  const rows = await q<{ account: Account; total: bigint }>(`select account, sum(p.amount)::bigint as total from postings p join journal j on j.id = p.journal_id where j.org_id = $1 group by account`, [orgId])
  for (const r of rows) out[r.account] = r.total
  return out
}

/** Debt that already exists for these accruals, for example after a returned payment. */
export async function owedFor(q: Sql, orgId: string, references: string[]): Promise<Map<string, bigint>> {
  const rows = await q<{ reference: string; total: bigint }>(`select j.reference, (-sum(p.amount))::bigint as total from postings p join journal j on j.id = p.journal_id
    where j.org_id = $1 and p.account = 'owed' and j.reference = any ($2::text[]) group by j.reference`, [orgId, references])
  return new Map(rows.map(r => [r.reference, r.total]))
}
