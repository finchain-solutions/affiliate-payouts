import { audit, need, type Actor, type App } from '../app.ts'
import { conflict, invalid, notFound } from '../core/errors.ts'
import { formatAmount } from '../core/money.ts'
import type { Network } from '../core/address.ts'
import { NEXT, OPEN, REPAYABLE, type PayoutStatus } from '../core/states.ts'
import { one, type Sql } from '../db.ts'
import { PartnerDuplicate, PartnerRejected, type Account, type Transfer } from '../partner/types.ts'
import { createBatch, pool } from './batches.ts'
import { balances, post, type Entry } from './ledger.ts'
import { mail } from './mail.ts'

/** The partner forgets an idempotency key after 24 hours. Past this age a request is never repeated by the machine. */
const SAFE_TO_REPEAT = 23 * 3600_000

export async function accountOf(app: App, orgId: string): Promise<Account> {
  const o = await one(app.db.q('select partner_customer, partner_wallet from organizations where id = $1', [orgId]))
  if (!o?.partner_customer || !o.partner_wallet) throw new Error('The organization has no account at the partner')
  return { customer: o.partner_customer, wallet: o.partner_wallet }
}
export const pause = (q: Sql, orgId: string, reason: string) =>
  q('update organizations set paused_reason = coalesce(paused_reason, $2) where id = $1', [orgId, reason])

/** What stops the queue right now, in words for the screen. */
export async function queueState(q: Sql, app: App, orgId: string) {
  const org = await one(q('select * from organizations where id = $1', [orgId]))
  const b = await balances(q, orgId)
  const s = await one(q(`select coalesce(sum(amount + fee) filter (where status = 'queued'), 0)::bigint as queued,
      coalesce(sum(amount + fee) filter (where status = 'sending' or (status = 'review' and partner_id is null)), 0)::bigint as sending,
      coalesce(sum(amount) filter (where first_sent_at >= $2 and status not in ('failed', 'cancelled')), 0)::bigint as today
    from payouts where org_id = $1`, [orgId, new Date(app.now().toISOString().slice(0, 10))]))
  const available = b.partner - s.sending
  return { org, available, queued: s.queued as bigint, today: s.today as bigint, shortage: s.queued > available ? s.queued - available : 0n }
}

/**
 * Marks payouts as `sending` and commits before any request leaves. If the process dies after that,
 * the payout is found again by its deadline and the partner is asked about it first.
 */
async function claim(app: App, orgId: string, limit: number): Promise<any[]> {
  return app.db.tx(async q => {
    await q('select 1 from organizations where id = $1 for update', [orgId])
    const { org, available, today } = await queueState(q, app, orgId)
    const lease = (attempts: number) => new Date(app.now().getTime() + Math.min((app.retryMs ?? 60_000) * 2 ** attempts, 3600_000))
    const take = async (p: any) => one(q(`update payouts set status = 'sending', attempts = attempts + 1, first_sent_at = coalesce(first_sent_at, $2),
      next_attempt_at = $3, updated_at = $2 where id = $1 returning *`, [p.id, app.now(), lease(p.attempts)]))
    const out: any[] = []
    for (const p of await q(`select * from payouts where org_id = $1 and status = 'sending' and next_attempt_at <= $2 order by next_attempt_at limit $3 for update skip locked`, [orgId, app.now(), limit])) {
      out.push({ ...await take(p), mayPost: !org.paused_reason })
    }
    if (org.paused_reason || org.kyb_status !== 'approved') return out
    let money = available, room = org.daily_limit - today
    for (const p of await q(`select * from payouts where org_id = $1 and status = 'queued' and (next_attempt_at is null or next_attempt_at <= $2)
      order by created_at, id limit $3 for update skip locked`, [orgId, app.now(), limit - out.length])) {
      // Stops at the first payout that does not fit instead of letting smaller ones overtake it for ever.
      if (p.amount + p.fee > money || p.amount > room) break
      money -= p.amount + p.fee
      room -= p.amount
      out.push({ ...await take(p), mayPost: true })
    }
    return out
  })
}

/** Sends what is approved, funded and within limits. Safe to run in several processes at once. */
export async function dispatch(app: App, limit = 50): Promise<number> {
  let done = 0
  for (const { org_id } of await app.db.q("select distinct org_id from payouts where status in ('queued', 'sending')")) {
    const claimed = await claim(app, org_id, limit)
    await pool(claimed, 8, p => deliver(app, p))
    done += claimed.length
  }
  return done
}

async function deliver(app: App, p: any): Promise<void> {
  const first = p.attempts === 1
  const move = (to: PayoutStatus, error: string, extra = '') => app.db.tx(async q => {
    const [row] = await q(`update payouts set status = $2, last_error = $3, updated_at = $4 ${extra} where id = $1 and status = 'sending' returning reference`, [p.id, to, error, app.now()])
    if (row) await audit(q, app, p.org_id, 'system', `payout.${to}`, row.reference, { reason: error })
  })
  const notSentYet = ', attempts = 0, first_sent_at = null'
  try {
    const account = await accountOf(app, p.org_id)
    if (!first) {
      const found = (await app.partner.list(account, new Date(p.first_sent_at.getTime() - 3600_000))).filter(t => t.reference === p.id)
      if (found.length > 1) await pause(app.db.q, p.org_id, `The partner has ${found.length} transfers for payout ${p.reference}`)
      if (found.length) return void await applyTransfer(app, p.id, found[0])
      if (!p.mayPost) return
      if (app.now().getTime() - p.first_sent_at.getTime() > SAFE_TO_REPEAT) {
        return await move('review', 'The partner never confirmed this payout and has no record of it. A person has to check before it is paid again.')
      }
    }
    let verdict
    try { verdict = await app.screening.check(p.network as Network, p.address) } catch {
      if (!first) return
      return await move('queued', 'Waiting for the screening service', `${notSentYet}, next_attempt_at = '${new Date(app.now().getTime() + 5 * 60_000).toISOString()}'`)
    }
    if (verdict === 'sanctioned' || (verdict === 'risk' && !p.released?.codes.includes('risk'))) {
      const text = verdict === 'sanctioned' ? 'The address is on a sanctions list' : 'The address became risky after approval'
      return first ? await move('held', text, notSentYet) : await move('review', text)
    }
    await applyTransfer(app, p.id, await app.partner.send(account, { payoutId: p.id, amount: p.amount, fee: p.fee, network: p.network, address: p.address }))
  } catch (e) {
    const text = (e as Error).message
    if (e instanceof PartnerDuplicate || (e instanceof PartnerRejected && !first)) return await move('review', text)
    if (e instanceof PartnerRejected) return await move('failed', text)
    // No clear answer: stays `sending`. The next attempt starts with a question, not with a payment.
    await app.db.q("update payouts set last_error = $2 where id = $1 and status = 'sending'", [p.id, text])
  }
}

/** The only place where a partner's answer changes a payout and the ledger. Calling it twice changes nothing. */
export async function applyTransfer(app: App, payoutId: string, t: Transfer): Promise<PayoutStatus> {
  return app.db.tx(async q => {
    const p = await one(q('select p.*, r.email, o.name as org from payouts p join recipients r on r.id = p.recipient_id join organizations o on o.id = p.org_id where p.id = $1 for update of p', [payoutId]))
    if (!p) throw notFound('Payout')
    const wrong = p.partner_id && p.partner_id !== t.id ? 'has a second transfer'
      : t.amount !== p.amount ? `was sent as ${formatAmount(t.amount)} instead of ${formatAmount(p.amount)}`
      : t.fee !== p.fee ? `cost ${formatAmount(t.fee)} instead of ${formatAmount(p.fee)}`
      : t.address !== null && t.address.toLowerCase() !== p.address.toLowerCase() ? 'went to another address' : null
    if (wrong) await pause(q, p.org_id, `Payout ${p.reference} ${wrong} at the partner`)
    if (p.partner_id && p.partner_id !== t.id) return p.status

    const from = p.status as PayoutStatus
    if (from === t.status || !NEXT[from].includes(t.status)) {
      await q('update payouts set partner_id = coalesce(partner_id, $2) where id = $1', [p.id, t.id])
      return from
    }
    await q('update payouts set status = $2, partner_id = $3, tx_hash = coalesce($4, tx_hash), last_error = $5, updated_at = $6 where id = $1',
      [p.id, t.status, t.id, t.txHash, t.status === 'review' || t.status === 'returning' || t.status === 'returned' ? `Partner: ${t.partnerState}` : null, app.now()])

    const done = new Set((await q('select kind from journal where payout_id = $1', [p.id])).map(j => j.kind))
    const cost: bigint = p.amount + p.fee
    const entries: Entry[] = []
    const add = (kind: Entry['kind'], lines: Entry['lines']) => { if (!done.has(kind)) entries.push({ kind, payoutId: p.id, reference: p.reference, lines }) }
    add('send', { in_transit: cost, partner: -cost })
    if (t.status === 'paid') add('settle', { owed: p.amount, fees: p.fee, in_transit: -cost })
    if (t.status === 'returned') add('refund', { partner: cost, in_transit: -cost })
    await post(q, app, p.org_id, entries)

    if (t.status === 'paid') await mail(q, app, p.email, `${p.org} paid you ${formatAmount(p.amount)} USDC`, `Reference: ${p.reference}\nNetwork: ${p.network}\nAddress: ${p.address}\nTransaction: ${t.txHash ?? 'see your wallet'}`)
    if (t.status === 'returned') await mail(q, app, p.email, 'Your payout came back', `${formatAmount(p.amount)} USDC could not be delivered to ${p.address}. Please check your wallet. ${p.org} will send the money again.`)
    await audit(q, app, p.org_id, 'system', `payout.${t.status}`, p.reference, { transfer: t.id, partnerState: t.partnerState })
    return t.status
  })
}

/** Reads back every open transfer. Webhooks are only a hint; this is what makes a lost one harmless. */
export async function syncOpen(app: App, orgId?: string): Promise<{ checked: number; failed: number }> {
  const rows = await app.db.q('select id, partner_id from payouts where partner_id is not null and status = any ($1::text[]) and ($2::uuid is null or org_id = $2) order by updated_at limit 2000', [OPEN, orgId ?? null])
  let failed = 0
  await pool(rows, 8, async p => {
    try { await applyTransfer(app, p.id, await app.partner.get(p.partner_id)) } catch { failed++ }
  })
  return { checked: rows.length, failed }
}

/** Stores a signed event once and answers at once; the work happens in `processEvents`. */
export async function receiveWebhook(app: App, headers: Headers, raw: string): Promise<void> {
  let event
  try { event = await app.partner.verifyWebhook(headers, raw, app.now()) } catch { throw invalid('The signature is not valid') }
  if (!event.transferId) return
  await app.db.q('insert into partner_events (id, received_at, object_id, raw) values ($1, $2, $3, $4) on conflict (id) do nothing', [event.eventId, app.now(), event.transferId, raw])
}

export async function processEvents(app: App): Promise<void> {
  for (const e of await app.db.q('select * from partner_events where processed_at is null order by received_at limit 200')) {
    try {
      // The state inside an event can be old by now, so it is read again from the source.
      const t = await app.partner.get(e.object_id)
      const p = await one(app.db.q('select id from payouts where partner_id = $1 or id::text = $2', [t.id, t.reference]))
      const result = p ? await applyTransfer(app, p.id, t) : 'not ours'
      await app.db.q('update partner_events set processed_at = $2, result = $3 where id = $1', [e.id, app.now(), result])
    } catch (err) {
      await app.db.q('update partner_events set result = $2 where id = $1', [e.id, (err as Error).message])
    }
  }
}

async function decide(app: App, actor: Actor, payoutId: string, note: string, work: (q: Sql, p: any) => Promise<string>): Promise<void> {
  need(actor, 'approver')
  if (!note?.trim()) throw invalid('Write the reason')
  await app.db.tx(async q => {
    const p = await one(q('select * from payouts where id = $1 and org_id = $2 for update', [payoutId, actor.orgId]))
    if (!p) throw notFound('Payout')
    await audit(q, app, actor.orgId, actor, await work(q, p), p.reference, { note: note.trim() })
  })
}

/** Stops a payout that has not left yet and removes the debt. */
export const cancelPayout = (app: App, actor: Actor, payoutId: string, note: string) => decide(app, actor, payoutId, note, async (q, p) => {
  if (p.status !== 'queued' && p.status !== 'held') throw conflict('too_late', 'The payout has already left the queue')
  await q("update payouts set status = 'cancelled', last_error = $2, updated_at = $3 where id = $1", [p.id, note.trim(), app.now()])
  await post(q, app, p.org_id, [{ kind: 'write_off', payoutId: p.id, reference: p.reference, lines: { owed: p.amount, commissions: -(p.amount as bigint) } }])
  return 'payout.cancelled'
})

/** Lets a held payout go on. The address is screened again before sending, and a sanctions hit stops it again. */
export const releaseHeld = (app: App, actor: Actor, payoutId: string, note: string) => decide(app, actor, payoutId, note, async (q, p) => {
  if (p.status !== 'held') throw conflict('wrong_status', 'The payout is not on hold')
  const codes = [...new Set([...(p.released?.codes ?? []), 'risk'])]
  await q("update payouts set status = 'queued', next_attempt_at = null, released = $2::jsonb, updated_at = $3 where id = $1", [p.id, JSON.stringify({ by: actor.name, note: note.trim(), codes }), app.now()])
  return 'payout.released'
})

/** A person has checked with the partner that nothing was sent. The debt stays, and the accrual can be paid again. */
export const confirmNotSent = (app: App, actor: Actor, payoutId: string, note: string) => decide(app, actor, payoutId, note, async (q, p) => {
  if (p.status !== 'review' || p.partner_id) throw conflict('wrong_status', 'The partner has a transfer for this payout, so its status decides')
  await q("update payouts set status = 'failed', last_error = $2, updated_at = $3 where id = $1", [p.id, note.trim(), app.now()])
  return 'payout.confirmed_not_sent'
})

/** Puts returned and failed payouts into a new batch, which goes through the same checks and approval. */
export async function payAgain(app: App, actor: Actor, batchId: string): Promise<{ id: string | null }> {
  need(actor, 'operator')
  const rows = await app.db.q(`select p.reference, p.amount, p.note, r.external_id, b.name from payouts p join recipients r on r.id = p.recipient_id join batches b on b.id = p.batch_id
    where p.batch_id = $1 and p.org_id = $2 and p.status = any ($3::text[])
    and not exists (select 1 from payouts x where x.org_id = p.org_id and x.reference = p.reference and x.status not in ('returned', 'failed', 'cancelled'))`, [batchId, actor.orgId, REPAYABLE])
  if (!rows.length) throw invalid('Nothing to pay again')
  return createBatch(app, actor, `${rows[0].name}: again`.slice(0, 100), rows.map((r, i) => ({ line: i + 1, recipient: r.external_id, amount: formatAmount(r.amount), reference: r.reference, note: r.note })), { source: 'repeat' })
}

export async function getPayout(app: App, actor: Actor, payoutId: string): Promise<any> {
  if (!/^[0-9a-f-]{36}$/.test(payoutId)) throw notFound('Payout')
  const p = await one(app.db.q('select id, batch_id, reference, amount, fee, network, address, status, partner_id, tx_hash, last_error, updated_at from payouts where id = $1 and org_id = $2', [payoutId, actor.orgId]))
  if (!p) throw notFound('Payout')
  return p
}
