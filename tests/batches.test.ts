import { beforeEach, expect, test } from 'vitest'
import { approveBatch, cancelBatch, createBatch, getBatch, readAccruals, recheck, releaseIssues, removePayout, returnBatch, submitBatch } from '../src/services/batches.ts'
import { rejectWallet, submitWallet, listRecipients } from '../src/services/recipients.ts'
import { evm, world, type World } from './world.ts'

let w: World
beforeEach(async () => { w = await world() })
const issues = async (ref: string) => (await w.payout(ref)).issues.map((i: any) => i.code)

test('500 rows load, and every bad row is listed with its line', async () => {
  for (let i = 1; i <= 5; i++) await w.recipient(i)
  const rows = Array.from({ length: 500 }, (_, i) => `A${i % 5 + 1},${10 + i}.25,W9-${i}`)
  rows[10] = 'A99,5,W9-x'
  rows[20] = 'A1,12.5.0,W9-y'
  rows[30] = 'A1,50,W9-0'
  rows[40] = 'A1,50,'
  const csv = 'affiliate_id,amount,reference\n' + rows.join('\n')
  const bad = await createBatch(w.app, w.oleh, 'Week 9', readAccruals(csv), { source: 'file' })
  expect(bad).toMatchObject({ id: null, accepted: 496 })
  expect(bad.errors.map(e => e.line)).toEqual([12, 22, 32, 42])
  expect(await w.statuses()).toEqual({})
  const ok = await createBatch(w.app, w.oleh, 'Week 9', readAccruals(csv), { source: 'file', partial: true })
  expect((await getBatch(w.app, w.oleh, ok.id!)).payouts).toHaveLength(496)
})

test('the same accrual cannot be loaded twice, not even by two people at once', async () => {
  await w.recipient(1)
  expect((await w.draft([[1, 50, 'R1']])).id).toBeTruthy()
  expect((await w.draft([[1, 50, 'R1']])).errors[0].message).toContain('already being paid')
  const both = await Promise.allSettled([w.draft([[1, 60, 'R2']]), w.draft([[1, 60, 'R2']])])
  expect(both.filter(r => r.status === 'fulfilled' && r.value.id).length).toBe(1)
  await expect(w.db.q("insert into payouts select gen_random_uuid(), org_id, batch_id, recipient_id, reference, note, amount, fee, wallet_id, network, address, status, issues, released, null, 0, null, null, null, null, created_at, updated_at from payouts where reference = 'R1'")).rejects.toThrow(/payouts_once/)
})

test('author cannot approve, even with both roles; the code works once', async () => {
  await w.recipient(1)
  const both = await w.person('Bo', 'operator', 'approver')
  const { id } = await createBatch(w.app, both, 'Mine', [{ line: 2, recipient: 'A1', amount: '50', reference: 'R1' }], { source: 'file' })
  await submitBatch(w.app, both, id!)
  const hash = (await getBatch(w.app, both, id!)).content_hash
  w.advance(60_000)
  await expect(approveBatch(w.app, both, id!, hash, await w.code('bo@test.io'))).rejects.toMatchObject({ code: 'same_person' })
  await expect(approveBatch(w.app, w.oleh, id!, hash, '1')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(w.db.q('update batches set approved_by = $2 where id = $1', [id, both.userId])).rejects.toThrow(/check/)
  await expect(approveBatch(w.app, w.petra, id!, hash, '000000')).rejects.toMatchObject({ code: 'wrong_code' })
  const code = await w.code('petra@test.io')
  await approveBatch(w.app, w.petra, id!, hash, code)
  const second = await w.draft([[1, 70, 'R2']])
  await submitBatch(w.app, w.oleh, second.id!)
  await expect(approveBatch(w.app, w.petra, second.id!, (await getBatch(w.app, w.petra, second.id!)).content_hash, code)).rejects.toMatchObject({ code: 'wrong_code' })
})

test('any change cancels the request for approval', async () => {
  await w.recipient(1)
  await w.recipient(2)
  const { id } = await w.draft([[1, 50, 'R1'], [2, 60, 'R2']])
  await submitBatch(w.app, w.oleh, id!)
  const old = (await getBatch(w.app, w.petra, id!)).content_hash
  await removePayout(w.app, w.oleh, (await w.payout('R2')).id)
  expect((await getBatch(w.app, w.petra, id!)).status).toBe('draft')
  await submitBatch(w.app, w.oleh, id!)
  w.advance(30_000)
  await expect(approveBatch(w.app, w.petra, id!, old, await w.code('petra@test.io'))).rejects.toMatchObject({ code: 'changed' })
  // The refused approval did not spend the code.
  await approveBatch(w.app, w.petra, id!, (await getBatch(w.app, w.petra, id!)).content_hash, await w.code('petra@test.io'))
  await expect(w.db.q("update payouts set amount = amount + 1 where reference = 'R1'")).rejects.toThrow('cannot be edited')
  await expect(removePayout(w.app, w.oleh, (await w.payout('R1')).id)).rejects.toMatchObject({ code: 'wrong_status' })
})

test('a batch with a problem cannot be submitted; a risky one needs an approver and a reason', async () => {
  await w.recipient(1, evm(900))
  await w.recipient(2, evm(901))
  await w.recipient(3, null)
  await w.recipient(4)
  await w.recipient(5, evm(4))
  const { id } = await w.draft([[1, 50, 'sanctioned'], [2, 50, 'risky'], [3, 50, 'nowallet'], [4, 6000, 'big'], [4, 5, 'small'], [5, 40, 'shared']])
  expect(await issues('sanctioned')).toEqual(['sanctioned'])
  expect(await issues('risky')).toEqual(['risk'])
  expect(await issues('nowallet')).toEqual(['no_wallet'])
  expect(await issues('big')).toContain('over_limit')
  expect(await issues('small')).toContain('under_minimum')
  expect(await issues('shared')).toEqual(['shared_wallet'])
  await expect(submitBatch(w.app, w.oleh, id!)).rejects.toMatchObject({ code: 'has_issues' })
  for (const r of ['sanctioned', 'nowallet', 'big', 'small']) await removePayout(w.app, w.oleh, (await w.payout(r)).id)
  await expect(releaseIssues(w.app, w.oleh, (await w.payout('risky')).id, 'fine')).rejects.toMatchObject({ code: 'forbidden' })
  for (const r of ['risky', 'shared']) await releaseIssues(w.app, w.petra, (await w.payout(r)).id, 'Checked by phone')
  await submitBatch(w.app, w.oleh, id!)
  // A sanctions hit has no release at all.
  const { id: b2 } = await w.draft([[1, 51, 'S2']])
  await expect(releaseIssues(w.app, w.petra, (await w.payout('S2')).id, 'please')).rejects.toMatchObject({ code: 'invalid' })
  await cancelBatch(w.app, w.oleh, b2!)
})

test('no answer from screening is not a pass', async () => {
  await w.recipient(1)
  w.screening.down = true
  const { id } = await w.draft([[1, 50, 'R1']])
  expect(await issues('R1')).toEqual(['not_screened'])
  w.screening.down = false
  await recheck(w.app, id!)
  expect(await issues('R1')).toEqual([])
})

test('a changed wallet waits 24 hours, and the manager can stop it', async () => {
  await w.recipient(1)
  expect((await w.wallet(1, evm(50))).immediate).toBe(false)
  const { id } = await w.draft([[1, 50, 'R1']])
  expect((await w.payout('R1')).address.toLowerCase()).toBe(evm(1))
  expect(await issues('R1')).toEqual(['wallet_change'])
  await submitBatch(w.app, w.oleh, id!)
  w.advance(24 * 3600_000)
  const hash = (await getBatch(w.app, w.petra, id!)).content_hash
  await expect(approveBatch(w.app, w.petra, id!, hash, await w.code('petra@test.io'))).rejects.toMatchObject({ code: 'wallet_changed' })
  await returnBatch(w.app, w.petra, id!, 'New wallet')
  await recheck(w.app, id!)
  expect((await w.payout('R1')).address.toLowerCase()).toBe(evm(50))
  expect(await issues('R1')).toEqual(['new_wallet'])

  await w.wallet(1, evm(66))
  await rejectWallet(w.app, w.oleh, (await listRecipients(w.app, w.oleh))[0].change_id)
  w.advance(48 * 3600_000)
  expect((await listRecipients(w.app, w.oleh))[0].address.toLowerCase()).toBe(evm(50))
})

test('an address that was not confirmed by email is never used', async () => {
  await w.recipient(1, null)
  await submitWallet(w.app, await w.tokenFrom('r1@aff.io', 'wallet-form'), 'base', evm(1))
  await w.draft([[1, 50, 'R1']])
  expect(await issues('R1')).toEqual(['no_wallet'])
})
