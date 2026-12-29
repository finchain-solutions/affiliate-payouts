import { beforeEach, expect, test } from 'vitest'
import { NEXT, type PayoutStatus } from '../src/core/states.ts'
import type { TransferStatus } from '../src/partner/types.ts'
import { submitBatch } from '../src/services/batches.ts'
import { balances } from '../src/services/ledger.ts'
import { reconcile, recordDeposit, report, resume, stop } from '../src/services/money.ts'
import { applyTransfer, cancelPayout, confirmNotSent, dispatch, payAgain, releaseHeld, syncOpen } from '../src/services/payouts.ts'
import { evm, m, world, type World } from './world.ts'

let w: World
beforeEach(async () => { w = await world() })
const books = () => balances(w.db.q, w.orgId)
const transfers = async () => (await w.db.q('select count(*)::int as n from sim_transfers'))[0].n
const HOUR = 3600_000

test('from approval to paid, with books and report that agree', async () => {
  await w.recipient(1)
  await w.recipient(2)
  await w.approved([[1, 100.5, 'R1'], [2, 250, 'R2']])
  expect(await books()).toMatchObject({ owed: -m(350.5), partner: m(100_000) })
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 2 })
  expect(await books()).toEqual({ funding: -m(100_000), partner: m(99_649.3), in_transit: 0n, owed: 0n, commissions: m(350.5), fees: m(0.2) })
  expect(await reconcile(w.app, w.orgId)).toEqual({ ok: true, issues: [] })
  const r = await report(w.app, w.carl, '2027-03-01', '2027-03-01')
  expect(r.summary).toMatchObject({ payouts: 2, total: m(350.7), ledger: m(350.7), matches: true })
  expect(r.csv.trim().split('\r\n')).toHaveLength(3)
  expect((await w.lastLetter('r1@aff.io')).some(l => l.subject.includes('paid you 100.50'))).toBe(true)
})

test('1000 payouts, two workers at once, answers get lost: nobody is paid twice', async () => {
  for (let i = 1; i <= 20; i++) await w.recipient(i)
  await w.approved(Array.from({ length: 1000 }, (_, i) => [i % 20 + 1, (1000 + i) / 100, `R${i}`]))
  for (let round = 0; round < 40; round++) {
    w.sim!.outage = round % 5 === 1 ? 'answer_lost' : round % 5 === 3 ? 'request_lost' : 'none'
    await Promise.all([dispatch(w.app, 60), dispatch(w.app, 60)])
    await syncOpen(w.app)
    w.advance(150_000)
  }
  expect(await w.statuses()).toEqual({ paid: 1000 })
  expect(await transfers()).toBe(1000)
  expect((await reconcile(w.app, w.orgId)).ok).toBe(true)
}, 180_000)

test('the answer is lost: the payout is found at the partner, not sent again', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1']])
  w.sim!.outage = 'answer_lost'
  await dispatch(w.app)
  expect((await w.payout('R1')).status).toBe('sending')
  await dispatch(w.app)
  expect((await w.payout('R1')).attempts).toBe(1)
  w.sim!.outage = 'none'
  w.advance(HOUR)
  await w.run()
  expect((await w.payout('R1')).status).toBe('paid')
  expect(await transfers()).toBe(1)
})

test('the process dies between "sending" and the request', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1']])
  const { send } = w.sim!
  w.sim!.send = () => new Promise(() => {})
  void dispatch(w.app)
  await expect.poll(async () => (await w.payout('R1')).status).toBe('sending')
  w.sim!.send = send
  w.advance(HOUR)
  await w.run()
  expect((await w.payout('R1')).status).toBe('paid')
  expect(await transfers()).toBe(1)
})

test('after 23 hours without an answer a person decides, and the debt stays', async () => {
  await w.recipient(1)
  const batch = await w.approved([[1, 100, 'R1']])
  w.sim!.outage = 'request_lost'
  await dispatch(w.app)
  w.advance(25 * HOUR)
  await dispatch(w.app)
  expect((await w.payout('R1')).status).toBe('sending')
  w.sim!.outage = 'none'
  w.advance(2 * HOUR)
  await dispatch(w.app)
  expect((await w.payout('R1')).status).toBe('review')
  await expect(payAgain(w.app, w.oleh, batch)).rejects.toThrow('Nothing')
  await confirmNotSent(w.app, w.petra, (await w.payout('R1')).id, 'Partner support confirmed')
  const again = await payAgain(w.app, w.oleh, batch)
  await w.approve(again.id!)
  expect((await books()).owed).toBe(-m(100))
  await w.run()
  expect((await w.payout('R1')).status).toBe('paid')
  expect(await books()).toMatchObject({ owed: 0n, commissions: m(100) })
})

test('an undeliverable payout returns the money and keeps the debt, then can be paid to a new wallet', async () => {
  await w.recipient(1)
  w.sim!.undeliverable.add((await w.db.q('select address from wallets'))[0].address)
  const batch = await w.approved([[1, 100, 'R1']])
  await dispatch(w.app)
  w.advance(2500)
  await syncOpen(w.app)
  expect((await w.payout('R1')).status).toBe('returning')
  await expect(payAgain(w.app, w.oleh, batch)).rejects.toThrow('Nothing')
  await w.run()
  expect((await w.payout('R1')).status).toBe('returned')
  expect(await books()).toMatchObject({ partner: m(100_000), in_transit: 0n, owed: -m(100) })
  await w.wallet(1, evm(70))
  w.advance(25 * HOUR)
  await w.approve((await payAgain(w.app, w.oleh, batch)).id!)
  await w.run()
  expect((await w.payout('R1')).status).toBe('paid')
  expect((await reconcile(w.app, w.orgId)).ok).toBe(true)
})

test('not enough money: the queue waits in order and goes on after a deposit', async () => {
  w = await world({ deposit: 150 })
  await w.recipient(1)
  await w.approved([[1, 100, 'R1'], [1, 90, 'R2']])
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 1, queued: 1 })
  await w.sim!.deposit({ customer: 'cust_1', wallet: 'wallet_1' }, m(100))
  const r = await reconcile(w.app, w.orgId)
  expect(r).toMatchObject({ ok: true, issues: [{ level: 'warning' }] })
  await recordDeposit(w.app, w.carl, '100', 'dep-2')
  await expect(recordDeposit(w.app, w.carl, '100', 'dep-2')).rejects.toMatchObject({ code: 'duplicate' })
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 2 })
})

test('the daily limit holds the rest until tomorrow', async () => {
  await w.recipient(1)
  await w.db.q('update organizations set daily_limit = $1', [m(150)])
  await w.approved([[1, 100, 'R1'], [1, 90, 'R2']])
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 1, queued: 1 })
  w.advance(24 * HOUR)
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 2 })
})

test('an address that becomes sanctioned after approval is held; release cannot get it through', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1']])
  w.screening.check = async () => 'sanctioned'
  await dispatch(w.app)
  const p = await w.payout('R1')
  expect(p).toMatchObject({ status: 'held', first_sent_at: null })
  await releaseHeld(w.app, w.petra, p.id, 'try')
  await dispatch(w.app)
  expect((await w.payout('R1')).status).toBe('held')
  await cancelPayout(w.app, w.petra, p.id, 'Sanctioned')
  expect(await transfers()).toBe(0)
  expect(await books()).toMatchObject({ owed: 0n, commissions: 0n })
})

test('pause stops sending but not finding out what happened', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1'], [1, 90, 'R2']])
  w.sim!.outage = 'answer_lost'
  await dispatch(w.app, 1)
  w.sim!.outage = 'none'
  await stop(w.app, w.carl, 'Strange file')
  w.advance(HOUR)
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 1, queued: 1 })
  await expect(resume(w.app, w.petra, 'ok')).rejects.toMatchObject({ code: 'forbidden' })
  await resume(w.app, w.admin, 'File checked')
  await w.run()
  expect(await w.statuses()).toEqual({ paid: 2 })
})

test('reconciliation finds missing money and foreign transfers, and stops payouts', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1']])
  await w.run()
  await w.sim!.send({ customer: 'cust_1', wallet: 'wallet_1' }, { payoutId: crypto.randomUUID(), amount: m(500), fee: 0n, network: 'base', address: evm(3) })
  const r = await reconcile(w.app, w.orgId)
  expect(r.ok).toBe(false)
  expect(r.issues.map(i => i.text).join()).toMatch(/expect at least.*never asked for/)
  await w.approved([[1, 50, 'R2']])
  await w.run()
  expect((await w.payout('R2')).status).toBe('queued')
})

const REPORTED: TransferStatus[] = ['accepted', 'sent', 'review', 'returning', 'returned', 'paid']
test('every status and every event: only allowed moves happen, and a repeat changes nothing', async () => {
  await w.recipient(1)
  await submitBatch(w.app, w.oleh, (await w.draft([[1, 100, 'T']])).id!)
  const base = await w.payout('T')
  let n = 0
  for (const from of Object.keys(NEXT) as PayoutStatus[]) for (const to of REPORTED) {
    const id = crypto.randomUUID(), t = { id: `tr-${n}`, reference: id, status: to, partnerState: to, amount: base.amount, fee: base.fee, address: base.address, txHash: null }
    await w.db.q(`insert into payouts (id, org_id, batch_id, recipient_id, reference, amount, fee, network, address, status, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, $7, 'base', $8, $9, $10, $10)`, [id, base.org_id, base.batch_id, base.recipient_id, `M${n++}`, base.amount, base.fee, base.address, from, w.app.now()])
    const want = NEXT[from].includes(to) ? to : from
    expect(await applyTransfer(w.app, id, t), `${from} -> ${to}`).toBe(want)
    const before = await w.db.q('select kind from journal where payout_id = $1 order by kind', [id])
    expect(await applyTransfer(w.app, id, t)).toBe(want)
    expect(await w.db.q('select kind from journal where payout_id = $1 order by kind', [id])).toEqual(before)
    expect(before.map(j => j.kind)).toEqual(want === from ? [] : to === 'paid' ? ['send', 'settle'] : to === 'returned' ? ['refund', 'send'] : ['send'])
  }
})

test('a wrong amount at the partner pauses everything', async () => {
  await w.recipient(1)
  await w.approved([[1, 100, 'R1']])
  const p = await w.payout('R1')
  await w.db.q("update payouts set status = 'sending' where id = $1", [p.id])
  await applyTransfer(w.app, p.id, { id: 'x', reference: p.id, status: 'sent', partnerState: 's', amount: m(99), fee: p.fee, address: p.address, txHash: null })
  expect((await w.db.q('select paused_reason from organizations'))[0].paused_reason).toContain('99.00 instead of 100.00')
})

test('the database itself refuses to rewrite history', async () => {
  await expect(w.db.q('update postings set amount = 1')).rejects.toThrow('append-only')
  await expect(w.db.q('delete from journal')).rejects.toThrow('append-only')
  await expect(w.db.q("update audit set actor = 'x'")).rejects.toThrow('append-only')
  const j = (await w.db.q('select id from journal'))[0].id
  await expect(w.db.q("insert into postings values ($1, 'fees', 5)", [j])).rejects.toThrow('unbalanced')
})
