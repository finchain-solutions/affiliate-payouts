import { audit, need, toJson, type Actor, type App } from '../app.ts'
import { conflict, invalid } from '../core/errors.ts'
import { formatAmount, parseAmount } from '../core/money.ts'
import { writeCsv } from '../core/csv.ts'
import { id, one } from '../db.ts'
import { balances, post } from './ledger.ts'
import { accountOf, applyTransfer, pause, queueState, syncOpen } from './payouts.ts'

export async function recordDeposit(app: App, actor: Actor, amount: string, reference: string): Promise<void> {
  need(actor, 'accountant')
  let value: bigint
  try { value = parseAmount(String(amount)) } catch (e) { throw invalid((e as Error).message) }
  if (!reference?.trim() || value === 0n) throw invalid('Enter the amount and the transaction or bank reference')
  try {
    await app.db.tx(async q => {
      await post(q, app, actor.orgId, [{ kind: 'deposit', payoutId: null, reference: reference.trim(), lines: { partner: value, funding: -value } }])
      await audit(q, app, actor.orgId, actor, 'deposit.recorded', reference.trim(), { amount: value })
    })
  } catch (e) {
    if ((e as any).code === '23505') throw conflict('duplicate', 'This deposit is already recorded')
    throw e
  }
}

export interface Finding { level: 'error' | 'warning'; text: string }

/**
 * Compares our books with the partner's. An error stops new payouts until a person has looked.
 * Money the partner has and we did not record is only a warning: usually a deposit nobody entered yet.
 */
export async function reconcile(app: App, orgId: string): Promise<{ ok: boolean; issues: Finding[] }> {
  const sync = await syncOpen(app, orgId)
  if (sync.failed) throw new Error('The partner does not answer, so there is nothing to compare with')
  const account = await accountOf(app, orgId)
  const since = new Date(app.now().getTime() - 35 * 86400_000)
  // The partner is read first: whatever it already shows must be known to us, not the other way round.
  const theirs = await app.partner.list(account, since)
  const balance = await app.partner.balance(account)
  // A transfer whose answer was lost shows up here even after the queue has given up on it.
  for (const p of await app.db.q("select id from payouts where org_id = $1 and partner_id is null and status in ('sending', 'review')", [orgId])) {
    const found = theirs.find(t => t.reference === p.id)
    if (found) await applyTransfer(app, p.id, found)
  }
  return app.db.tx(async q => {
    const { available } = await queueState(q, app, orgId)
    const b = await balances(q, orgId)
    const issues: Finding[] = []
    const error = (text: string) => issues.push({ level: 'error', text })
    if (balance < available) error(`The partner has ${formatAmount(balance)} USDC, our books expect at least ${formatAmount(available)}`)
    if (balance > b.partner + b.in_transit) issues.push({ level: 'warning', text: `The partner has ${formatAmount(balance - b.partner)} USDC more than our books. Record the deposit.` })

    const ours = new Map((await q('select id, reference, status, amount, partner_id from payouts where org_id = $1 and (first_sent_at >= $2 or partner_id is not null)', [orgId, since])).map(p => [p.id, p]))
    const seen = new Map<string, string>()
    for (const t of theirs) {
      const p = t.reference ? ours.get(t.reference) : undefined
      if (!p) { error(`The partner has transfer ${t.id} for ${formatAmount(t.amount)} USDC that we never asked for`); continue }
      if (seen.has(p.id)) error(`Payout ${p.reference} has two transfers at the partner: ${seen.get(p.id)} and ${t.id}`)
      seen.set(p.id, t.id)
      if (p.amount !== t.amount) error(`Payout ${p.reference}: the partner shows ${formatAmount(t.amount)}, we show ${formatAmount(p.amount)}`)
      if (['paid', 'returned', 'failed', 'cancelled'].includes(p.status) && p.status !== t.status) error(`Payout ${p.reference} is ${p.status} here and ${t.partnerState} at the partner`)
    }
    const ok = !issues.some(i => i.level === 'error')
    await q('insert into reconciliations values ($1, $2, $3, $4, $5, $6, $7::jsonb)', [id(), orgId, app.now(), ok, b.partner, balance, JSON.stringify(issues)])
    if (!ok) await pause(q, orgId, `Reconciliation found differences: ${issues.find(i => i.level === 'error')!.text}`)
    await audit(q, app, orgId, 'system', ok ? 'reconciliation.ok' : 'reconciliation.failed', formatAmount(balance), { issues })
    return { ok, issues }
  })
}

export async function resume(app: App, actor: Actor, note: string): Promise<void> {
  need(actor, 'admin')
  if (!note?.trim()) throw invalid('Write what was wrong and how it was solved')
  await app.db.tx(async q => {
    const o = await one(q('select paused_reason from organizations where id = $1 for update', [actor.orgId]))
    if (!o.paused_reason) throw invalid('Payouts are not paused')
    await q('update organizations set paused_reason = null where id = $1', [actor.orgId])
    await audit(q, app, actor.orgId, actor, 'payouts.resumed', o.paused_reason, { note: note.trim() })
  })
}
export async function stop(app: App, actor: Actor, note: string): Promise<void> {
  need(actor, 'admin', 'approver', 'accountant')
  if (!note?.trim()) throw invalid('Write the reason')
  await app.db.tx(async q => {
    await pause(q, actor.orgId, `Stopped by ${actor.name}: ${note.trim()}`)
    await audit(q, app, actor.orgId, actor, 'payouts.paused', note.trim())
  })
}

export async function overview(app: App, actor: Actor): Promise<any> {
  const s = await queueState(app.db.q, app, actor.orgId)
  const runs = await app.db.q('select * from reconciliations where org_id = $1 order by at desc limit 10', [actor.orgId])
  const { id: _, partner_customer, partner_wallet, ...org } = s.org
  return { org: { ...org, connected: !!(partner_customer && partner_wallet) }, available: s.available, queued: s.queued, shortage: s.shortage, today: s.today, ledger: await balances(app.db.q, actor.orgId), reconciliations: runs, partner: app.partner.name, screening: app.screening.name }
}

function period(from: string, to: string): [Date, Date] {
  const a = new Date(`${from}T00:00:00Z`), b = new Date(`${to}T00:00:00Z`)
  if (!/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to) || isNaN(+a) || isNaN(+b) || a > b) throw invalid('Choose a period: from and to as YYYY-MM-DD')
  return [a, new Date(b.getTime() + 86400_000)]
}

/** Payouts and ledger are added up separately. If the two sums differ, the report says so. */
export async function report(app: App, actor: Actor, from: string, to: string): Promise<{ csv: string; summary: any }> {
  need(actor, 'accountant', 'admin', 'approver')
  const range = period(from, to)
  const rows = await app.db.q(`select j.at, p.reference, p.note, p.amount, p.fee, p.network, p.address, p.tx_hash, p.partner_id, r.external_id, r.name, r.country, b.name as batch, u.name as approved_by
    from payouts p join journal j on j.payout_id = p.id and j.kind = 'settle' join recipients r on r.id = p.recipient_id join batches b on b.id = p.batch_id left join users u on u.id = b.approved_by
    where p.org_id = $1 and p.status = 'paid' and j.at >= $2 and j.at < $3 order by j.at, p.reference`, [actor.orgId, ...range])
  const books = await one(app.db.q(`select coalesce(-sum(x.amount), 0)::bigint as total from postings x join journal j on j.id = x.journal_id
    where j.org_id = $1 and j.kind = 'settle' and x.account = 'in_transit' and j.at >= $2 and j.at < $3`, [actor.orgId, ...range]))
  const paid = rows.reduce((s, r) => s + r.amount, 0n), fees = rows.reduce((s, r) => s + r.fee, 0n)
  const csv = writeCsv([
    ['paid_at', 'reference', 'recipient_id', 'recipient', 'country', 'amount_usdc', 'fee_usdc', 'total_usdc', 'network', 'address', 'transaction', 'partner_transfer', 'batch', 'approved_by', 'note'],
    ...rows.map(r => [r.at.toISOString(), r.reference, r.external_id, r.name, r.country, formatAmount(r.amount), formatAmount(r.fee), formatAmount(r.amount + r.fee), r.network, r.address, r.tx_hash, r.partner_id, r.batch, r.approved_by, r.note]),
  ])
  return { csv, summary: { payouts: rows.length, paid, fees, total: paid + fees, ledger: books.total, matches: books.total === paid + fees } }
}

export async function setLimits(app: App, actor: Actor, l: Record<'min_payout' | 'max_payout' | 'max_batch' | 'daily_limit', string>): Promise<void> {
  need(actor, 'admin')
  let v: bigint[]
  try { v = [l.min_payout, l.max_payout, l.max_batch, l.daily_limit].map(x => parseAmount(String(x))) } catch (e) { throw invalid((e as Error).message) }
  if (v[0] > v[1] || v[1] > v[2] || v[1] > v[3]) throw invalid('One payout cannot be larger than the batch limit or the daily limit')
  await app.db.tx(async q => {
    await q('update organizations set min_payout = $2, max_payout = $3, max_batch = $4, daily_limit = $5 where id = $1', [actor.orgId, ...v])
    await audit(q, app, actor.orgId, actor, 'limits.changed', 'limits', JSON.parse(toJson({ min: v[0], max: v[1], batch: v[2], daily: v[3] })))
  })
}
