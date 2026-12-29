import { audit, need, toJson, type Actor, type App } from '../app.ts'
import { AppError, conflict, invalid, notFound } from '../core/errors.ts'
import { formatAmount, parseAmount } from '../core/money.ts'
import { readTable } from '../core/csv.ts'
import { sha256hex } from '../core/crypto.ts'
import { id, one, type Sql } from '../db.ts'
import type { Network } from '../core/address.ts'
import type { Verdict } from '../screening/index.ts'
import { confirmWithCode, countingWrongCodes } from './auth.ts'
import { COOLING, currentWallet } from './recipients.ts'
import { owedFor, post } from './ledger.ts'

export interface Row { line: number; recipient: string; amount: string; reference: string; note?: string }
export interface RowError { line: number; message: string }
/** `block` has to be fixed, `review` needs a decision by an approver, `info` is only shown. */
export interface Issue { code: string; level: 'block' | 'review' | 'info'; text: string }

const MAX_ROWS = 5000

export function readAccruals(csv: string): Row[] {
  try {
    return readTable(csv, {
      recipient: ['recipient_id', 'affiliate_id', 'partner_id'], amount: ['amount', 'payout', 'commission'],
      reference: ['reference', 'accrual_id', 'invoice', 'payment_id'], note: ['note', 'comment', 'period'],
    }, ['note'])
  } catch (e) { throw invalid((e as Error).message) }
}

export const feeFor = (app: App, amount: bigint) => app.fee.fixed + (amount * app.fee.bps + 9_999n) / 10_000n

/**
 * Checks every row and creates a draft. With errors and without `partial` nothing is saved, only the list of errors
 * comes back. One reference is one accrual: it can never be loaded twice while its payout is alive or paid.
 */
export async function createBatch(app: App, actor: Actor, name: string, rows: Row[], o: { partial?: boolean; source: string }): Promise<{ id: string | null; accepted: number; errors: RowError[] }> {
  if (actor.userId) need(actor, 'operator')
  if (!name?.trim()) throw invalid('Give the batch a name, for example "Week 52"')
  if (!Array.isArray(rows) || !rows.length) throw invalid('There are no rows to pay')
  if (rows.length > MAX_ROWS) throw invalid(`One batch can have up to ${MAX_ROWS} rows`)

  const refs = rows.map(r => String(r.reference ?? '').trim())
  const known = new Map((await app.db.q('select id, external_id from recipients where org_id = $1 and external_id = any ($2::text[])',
    [actor.orgId, rows.map(r => String(r.recipient ?? '').trim())])).map(r => [r.external_id, r.id]))
  const taken = new Map((await app.db.q(`select p.reference, p.status, b.name from payouts p join batches b on b.id = p.batch_id
    where p.org_id = $1 and p.reference = any ($2::text[]) and p.status not in ('returned', 'failed', 'cancelled')`, [actor.orgId, refs])).map(r => [r.reference, r]))

  const errors: RowError[] = [], seen = new Map<string, number>(), good: object[] = []
  rows.forEach((r, i) => {
    const recipient = String(r.recipient ?? '').trim(), reference = refs[i]
    const fail = (message: string) => errors.push({ line: r.line, message })
    if (!known.has(recipient)) return fail(recipient ? `Recipient ${recipient} is not in the list of recipients` : 'Recipient ID is empty')
    if (!reference || reference.length > 100) return fail('Reference is empty or longer than 100 characters')
    if (seen.has(reference)) return fail(`Reference ${reference} is repeated, first seen on line ${seen.get(reference)}`)
    const t = taken.get(reference)
    if (t) return fail(`Reference ${reference} is already ${t.status === 'paid' ? 'paid' : 'being paid'} in "${t.name}"`)
    let amount: bigint
    try { amount = parseAmount(String(r.amount ?? '')) } catch (e) { return fail(`Amount "${r.amount}": ${(e as Error).message}`) }
    if (amount === 0n) return fail('Amount is zero')
    seen.set(reference, r.line)
    good.push({ id: id(), recipient_id: known.get(recipient), reference, note: String(r.note ?? '').trim().slice(0, 200), amount: String(amount), fee: String(feeFor(app, amount)) })
  })
  if (!good.length || (errors.length && !o.partial)) return { id: null, accepted: good.length, errors }

  const batchId = id()
  try {
    await app.db.tx(async q => {
      await q('insert into batches (id, org_id, name, editors, source, created_at) values ($1, $2, $3, $4::uuid[], $5, $6)',
        [batchId, actor.orgId, name.trim().slice(0, 100), actor.userId ? [actor.userId] : [], o.source, app.now()])
      await q(`insert into payouts (id, org_id, batch_id, recipient_id, reference, note, amount, fee, created_at, updated_at)
        select x.id, $2, $3, x.recipient_id, x.reference, x.note, x.amount, x.fee, $4, $4
        from jsonb_to_recordset($1::jsonb) as x(id uuid, recipient_id uuid, reference text, note text, amount bigint, fee bigint)`,
        [JSON.stringify(good), actor.orgId, batchId, app.now()])
      await audit(q, app, actor.orgId, actor, 'batch.created', name.trim(), { rows: good.length, skipped: errors.length, source: o.source })
    })
  } catch (e) {
    if ((e as any).code === '23505') throw conflict('duplicate', 'Some of these references were loaded a moment ago by someone else. Load the file again.')
    throw e
  }
  await recheck(app, batchId)
  return { id: batchId, accepted: good.length, errors }
}

async function lockBatch(q: Sql, orgId: string, batchId: string): Promise<any> {
  const b = await one(q('select * from batches where id = $1 and org_id = $2 for update', [batchId, orgId]))
  if (!b) throw notFound('Batch')
  return b
}
const needStatus = (b: any, ...allowed: string[]) => {
  if (!allowed.includes(b.status)) throw conflict('wrong_status', `The batch is ${b.status}, so this is not possible any more`)
}

/** Runs `work` for every item, a few at a time. */
export async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  const left = items.values()
  await Promise.all(Array.from({ length: size }, async () => { for (const item of left) await work(item) }))
}

/** Takes the wallets that are in force now and repeats every check of a draft. */
export async function recheck(app: App, batchId: string): Promise<void> {
  const rows = await app.db.q(`select p.id, p.recipient_id, p.reference, p.amount, p.released, p.wallet_id as old_wallet, cur.id as wallet_id, cur.network, cur.address, cur.active_from,
      o.min_payout, o.max_payout,
      exists (select 1 from wallets w where w.recipient_id = r.id and w.rejected_at is null and w.active_from > $2) as changing,
      exists (select 1 from wallets w where w.recipient_id = r.id and w.id <> cur.id and w.rejected_at is null and w.active_from < cur.active_from) as replaced,
      exists (select 1 from wallets w join recipients r2 on r2.id = w.recipient_id where w.address = cur.address and w.recipient_id <> r.id and r2.org_id = r.org_id and w.active_from is not null and w.rejected_at is null) as shared,
      exists (select 1 from payouts x where x.org_id = p.org_id and x.recipient_id = p.recipient_id and x.amount = p.amount and x.id <> p.id
        and x.reference <> p.reference and x.status not in ('returned', 'failed', 'cancelled') and x.created_at > $3) as similar
    from payouts p join recipients r on r.id = p.recipient_id join organizations o on o.id = p.org_id ${currentWallet('$2')}
    where p.batch_id = $1 and p.status = 'draft'`, [batchId, app.now(), new Date(app.now().getTime() - 7 * 86400_000)])

  const verdicts = new Map<string, Verdict | 'unavailable'>()
  const wallets = new Map(rows.filter(r => r.address).map(r => [`${r.network}:${r.address}`, r]))
  await pool([...wallets], 8, async ([key, w]) => {
    verdicts.set(key, await app.screening.check(w.network as Network, w.address).catch(() => 'unavailable' as const))
  })

  const updates = rows.map(r => {
    const issues: Issue[] = []
    const add = (code: string, level: Issue['level'], text: string) => issues.push({ code, level, text })
    if (r.amount > r.max_payout) add('over_limit', 'block', `Above the limit of ${formatAmount(r.max_payout)} for one payout`)
    if (r.amount < r.min_payout) add('under_minimum', 'block', `Below the minimum of ${formatAmount(r.min_payout)}`)
    if (!r.address) add('no_wallet', 'block', 'The recipient has not confirmed a wallet yet')
    else {
      const v = verdicts.get(`${r.network}:${r.address}`)
      if (v === 'sanctioned') add('sanctioned', 'block', 'The address is on a sanctions list. It cannot be paid.')
      if (v === 'risk') add('risk', 'review', 'The screening service marks this address as risky')
      if (v === 'unavailable') add('not_screened', 'block', 'The screening service did not answer. Check again later.')
      if (r.shared) add('shared_wallet', 'review', 'Another recipient uses the same wallet')
      if (r.replaced && app.now().getTime() - r.active_from.getTime() < 7 * COOLING) add('new_wallet', 'info', 'The wallet was changed less than 7 days ago')
      if (r.changing) add('wallet_change', 'info', 'A change of wallet is waiting. This payout goes to the old one.')
    }
    if (r.similar) add('similar', 'review', 'The same recipient already has a payout of the same amount this week')
    // A decision is about one address and one set of findings. When they change, it has to be made again.
    const keep = r.released && r.old_wallet === r.wallet_id && issues.every(i => i.level !== 'review' || r.released.codes.includes(i.code))
    return { id: r.id, wallet_id: r.wallet_id, network: r.network, address: r.address, issues, released: keep ? r.released : null }
  })
  await app.db.tx(async q => {
    const b = await one(q('select status from batches where id = $1 for update', [batchId]))
    if (b?.status !== 'draft') return
    await q(`update payouts p set wallet_id = x.wallet_id, network = x.network, address = x.address, issues = x.issues, released = nullif(x.released, 'null'::jsonb), updated_at = $2
      from jsonb_to_recordset($1::jsonb) as x(id uuid, wallet_id uuid, network text, address text, issues jsonb, released jsonb) where p.id = x.id and p.status = 'draft'`,
      [JSON.stringify(updates), app.now()])
  })
}

export const unresolved = (p: { issues: Issue[]; released: any }) => p.issues.filter(i => i.level === 'block' || (i.level === 'review' && !p.released))

/** Fingerprint of exactly what will be paid. The approver signs this, not "whatever is in the batch by then". */
async function contentHash(payouts: any[]): Promise<string> {
  return sha256hex(JSON.stringify(payouts.map(p => [p.id, p.reference, String(p.amount), String(p.fee), p.network, p.address])))
}
const lines = (q: Sql, batchId: string) => q("select * from payouts where batch_id = $1 and status <> 'cancelled' order by id", [batchId])

export async function submitBatch(app: App, actor: Actor, batchId: string): Promise<void> {
  need(actor, 'operator')
  if (!actor.userId) throw new AppError(403, 'forbidden', 'Only a person can submit a batch')
  await getBatch(app, actor, batchId)
  await recheck(app, batchId)
  await app.db.tx(async q => {
    const b = await lockBatch(q, actor.orgId, batchId)
    needStatus(b, 'draft')
    const rows = await lines(q, batchId)
    if (!rows.length) throw invalid('The batch is empty')
    const open = rows.filter(p => unresolved(p).length).length
    if (open) throw conflict('has_issues', `${open} ${open === 1 ? 'payout needs' : 'payouts need'} attention before the batch can go to approval`)
    const total = rows.reduce((s, p) => s + p.amount, 0n)
    const org = await one(q('select max_batch from organizations where id = $1', [actor.orgId]))
    if (total > org.max_batch) throw conflict('batch_limit', `The total ${formatAmount(total)} is above the batch limit of ${formatAmount(org.max_batch)}`)
    await q(`update batches set status = 'submitted', submitted_by = $2, content_hash = $3, return_note = null,
      editors = case when $2 = any (editors) then editors else editors || $2::uuid end where id = $1`, [batchId, actor.userId, await contentHash(rows)])
    await audit(q, app, actor.orgId, actor, 'batch.submitted', b.name, { rows: rows.length, total })
  })
}

export async function approveBatch(app: App, actor: Actor, batchId: string, hash: string, code: string): Promise<void> {
  need(actor, 'approver')
  await countingWrongCodes(app, actor, () => app.db.tx(async q => {
    const b = await lockBatch(q, actor.orgId, batchId)
    needStatus(b, 'submitted')
    if (!actor.userId || b.editors.includes(actor.userId)) throw new AppError(403, 'same_person', 'You prepared this batch, so someone else has to approve it')
    const rows = await lines(q, batchId)
    if (hash !== b.content_hash || await contentHash(rows) !== hash) throw conflict('changed', 'The batch has changed since you opened it. Look at it again.')
    const moved = await q(`select r.external_id from payouts p join recipients r on r.id = p.recipient_id ${currentWallet('$2')}
      where p.batch_id = $1 and p.status = 'draft' and p.wallet_id is distinct from cur.id`, [batchId, app.now()])
    if (moved.length) throw conflict('wallet_changed', `The wallet has changed for: ${moved.map(m => m.external_id).join(', ')}. Return the batch so it can be checked again.`)
    await confirmWithCode(q, app, actor, code)

    await q("update batches set status = 'approved', approved_by = $2, approved_at = $3 where id = $1", [batchId, actor.userId, app.now()])
    await q("update payouts set status = 'queued', updated_at = $2 where batch_id = $1 and status = 'draft'", [batchId, app.now()])
    // A returned payout left its debt in the ledger. Paying it again must not record the same debt twice.
    const debt = await owedFor(q, actor.orgId, rows.map(p => p.reference))
    await post(q, app, actor.orgId, rows.map(p => ({ p, add: p.amount - (debt.get(p.reference) ?? 0n) })).filter(x => x.add !== 0n)
      .map(({ p, add }) => ({ kind: 'accrue', payoutId: p.id, reference: p.reference, lines: { commissions: add, owed: -add } })))
    await audit(q, app, actor.orgId, actor, 'batch.approved', b.name, { rows: rows.length, total: rows.reduce((s, p) => s + p.amount, 0n), hash })
  }))
}

export async function returnBatch(app: App, actor: Actor, batchId: string, note: string): Promise<void> {
  need(actor, 'approver')
  if (!note?.trim()) throw invalid('Say what has to be fixed')
  await app.db.tx(async q => {
    const b = await lockBatch(q, actor.orgId, batchId)
    needStatus(b, 'submitted')
    await q("update batches set status = 'draft', content_hash = null, return_note = $2 where id = $1", [batchId, note.trim()])
    await audit(q, app, actor.orgId, actor, 'batch.returned', b.name, { note: note.trim() })
  })
}

/** Any edit takes the batch back to a draft, so a request for approval never covers something else. */
export async function removePayout(app: App, actor: Actor, payoutId: string): Promise<void> {
  need(actor, 'operator')
  await app.db.tx(async q => {
    const p = await one(q('select * from payouts where id = $1 and org_id = $2', [payoutId, actor.orgId]))
    if (!p) throw notFound('Payout')
    const b = await lockBatch(q, actor.orgId, p.batch_id)
    needStatus(b, 'draft', 'submitted')
    await q("update payouts set status = 'cancelled', updated_at = $2 where id = $1 and status = 'draft'", [payoutId, app.now()])
    await q("update batches set status = 'draft', content_hash = null, editors = case when $2 = any (editors) then editors else editors || $2::uuid end where id = $1", [b.id, actor.userId])
    await audit(q, app, actor.orgId, actor, 'payout.removed', p.reference, { batch: b.name })
  })
}

export async function releaseIssues(app: App, actor: Actor, payoutId: string, note: string): Promise<void> {
  need(actor, 'approver')
  if (!note?.trim()) throw invalid('Write why this payout is fine')
  await app.db.tx(async q => {
    const p = await one(q('select * from payouts where id = $1 and org_id = $2', [payoutId, actor.orgId]))
    if (!p) throw notFound('Payout')
    const b = await lockBatch(q, actor.orgId, p.batch_id)
    needStatus(b, 'draft')
    if (b.editors.includes(actor.userId)) throw new AppError(403, 'same_person', 'You prepared this batch, so someone else has to decide')
    const codes = (p.issues as Issue[]).filter(i => i.level === 'review').map(i => i.code)
    if (!codes.length) throw invalid('This payout has nothing to decide on')
    await q('update payouts set released = $2::jsonb where id = $1', [payoutId, toJson({ by: actor.name, note: note.trim(), codes })])
    await audit(q, app, actor.orgId, actor, 'payout.released', p.reference, { codes, note: note.trim() })
  })
}

export async function cancelBatch(app: App, actor: Actor, batchId: string): Promise<void> {
  need(actor, 'operator')
  await app.db.tx(async q => {
    const b = await lockBatch(q, actor.orgId, batchId)
    needStatus(b, 'draft', 'submitted')
    await q("update batches set status = 'cancelled' where id = $1", [batchId])
    await q("update payouts set status = 'cancelled', updated_at = $2 where batch_id = $1 and status = 'draft'", [batchId, app.now()])
    await audit(q, app, actor.orgId, actor, 'batch.cancelled', b.name)
  })
}

export async function listBatches(app: App, actor: Actor): Promise<any[]> {
  return app.db.q(`select b.id, b.name, b.status, b.created_at, b.source, count(p.id)::int as rows, coalesce(sum(p.amount), 0)::bigint as total,
      count(p.id) filter (where p.status = 'paid')::int as paid,
      count(p.id) filter (where p.status in ('returned', 'failed', 'review', 'held'))::int as attention
    from batches b left join payouts p on p.batch_id = b.id and p.status <> 'cancelled'
    where b.org_id = $1 group by b.id order by b.created_at desc limit 200`, [actor.orgId])
}

export async function getBatch(app: App, actor: Actor, batchId: string): Promise<any> {
  const b = await one(app.db.q(`select b.*, s.name as submitted_name, a.name as approved_name from batches b
    left join users s on s.id = b.submitted_by left join users a on a.id = b.approved_by where b.id = $1 and b.org_id = $2`, [batchId, actor.orgId]))
  if (!b) throw notFound('Batch')
  const payouts = await app.db.q(`select p.*, r.external_id, r.name as recipient from payouts p join recipients r on r.id = p.recipient_id where p.batch_id = $1 order by r.external_id, p.reference`, [batchId])
  const live = payouts.filter(p => p.status !== 'cancelled')
  const { editors, ...rest } = b
  return { ...rest, mine: editors.includes(actor.userId), payouts, total: live.reduce((s, p) => s + p.amount, 0n), fees: live.reduce((s, p) => s + p.fee, 0n), open: live.filter(p => p.status === 'draft' && unresolved(p).length).length }
}
