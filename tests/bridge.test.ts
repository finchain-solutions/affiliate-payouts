import { expect, test } from 'vitest'
import { createApi } from '../src/api.ts'
import { b64, sha256 } from '../src/core/crypto.ts'
import { formatAmount, parseAmount } from '../src/core/money.ts'
import { bridgePartner } from '../src/partner/bridge.ts'
import { reconcile } from '../src/services/money.ts'
import { dispatch, processEvents, syncOpen } from '../src/services/payouts.ts'
import { evm, m, world } from './world.ts'

/** A small copy of the documented Bridge API: https://apidocs.bridge.xyz. It is our reading of the docs, not Bridge itself. */
function fakeBridge(start: number) {
  const transfers: any[] = [], posts: { key: string; body: any }[] = []
  const b = {
    transfers, posts, balance: m(start), reply: null as null | [number, any], dropAnswer: false,
    fetch: (async (url: string, o: RequestInit) => {
      const u = new URL(url), h = new Headers(o.headers)
      expect(h.get('api-key')).toBe('sk-test-1')
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })
      if (o.method === 'POST' && u.pathname === '/v0/transfers') {
        const body = JSON.parse(o.body as string), key = h.get('idempotency-key')!
        posts.push({ key, body })
        if (b.reply) return json(b.reply[1], b.reply[0])
        let t = transfers.find(x => x.key === key)
        if (!t) {
          const total = parseAmount(body.amount), fee = parseAmount(body.developer_fee)
          t = { ...body, key, id: `tr_${transfers.length + 1}`, state: 'funds_received', receipt: { developer_fee: body.developer_fee, final_amount: formatAmount(total - fee) } }
          transfers.push(t)
          b.balance -= total
        }
        if (b.dropAnswer) throw new TypeError('network')
        return json(t, 201)
      }
      if (u.pathname.startsWith('/v0/transfers/')) return json(transfers.find(t => u.pathname.endsWith(t.id)))
      if (u.pathname === '/v0/customers/cust_1/transfers') {
        const after = transfers.findIndex(t => t.id === u.searchParams.get('starting_after'))
        return json({ data: transfers.slice(after + 1, after + 1 + Number(u.searchParams.get('limit'))) })
      }
      if (u.pathname === '/v0/customers/cust_1/wallets/wallet_1') return json({ balances: [{ currency: 'usdc', balance: formatAmount(b.balance) }, { currency: 'usdb', balance: '9' }] })
      return json({ code: 'not_found' }, 404)
    }) as unknown as typeof fetch,
  }
  return b
}
async function setup() {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
  const pem = `-----BEGIN PUBLIC KEY-----\n${b64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))}\n-----END PUBLIC KEY-----`
  const bridge = fakeBridge(1000)
  const w = await world({ partner: bridgePartner({ apiKey: 'sk-test-1', webhookKey: pem, fetch: bridge.fetch }), deposit: 1000 })
  const api = createApi(w.app)
  let n = 0
  const hook = async (transfer: any, o: { age?: number; tamper?: boolean; eventId?: string } = {}) => {
    const raw = JSON.stringify({ event_id: o.eventId ?? `ev_${++n}`, event_category: 'transfer', event_type: 'transfer.updated.status_transitioned', event_object_id: transfer.id, event_object: transfer })
    const t = w.app.now().getTime() - (o.age ?? 0)
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, await sha256(`${t}.${raw}`))
    const res = await api.request('/webhooks/partner', { method: 'POST', headers: { 'X-Webhook-Signature': `t=${t},v0=${b64(new Uint8Array(sig))}` }, body: o.tamper ? raw + ' ' : raw })
    return res.status
  }
  await w.recipient(1)
  return { w, bridge, hook }
}

test('request, webhook, payment: the recipient gets the approved amount and the fee goes on top', async () => {
  const { w, bridge, hook } = await setup()
  await w.approved([[1, 100, 'R1']])
  await dispatch(w.app)
  const p = await w.payout('R1')
  expect(bridge.posts).toEqual([{ key: p.id, body: {
    client_reference_id: p.id, on_behalf_of: 'cust_1', amount: '100.10', developer_fee: '0.10',
    source: { payment_rail: 'bridge_wallet', currency: 'usdc', bridge_wallet_id: 'wallet_1' },
    destination: { payment_rail: 'base', currency: 'usdc', to_address: p.address },
  } }])
  expect(p.status).toBe('accepted')
  bridge.transfers[0].state = 'payment_processed'
  bridge.transfers[0].receipt.destination_tx_hash = '0xabc'
  expect(await hook(bridge.transfers[0])).toBe(200)
  await processEvents(w.app)
  expect(await w.payout('R1')).toMatchObject({ status: 'paid', tx_hash: '0xabc' })
  expect(await reconcile(w.app, w.orgId)).toEqual({ ok: true, issues: [] })
})

test('webhooks: forged, old, repeated and late ones do no harm', async () => {
  const { w, bridge, hook } = await setup()
  await w.approved([[1, 100, 'R1']])
  await dispatch(w.app)
  const t = bridge.transfers[0]
  expect(await hook(t, { tamper: true })).toBe(400)
  expect(await hook(t, { age: 11 * 60_000 })).toBe(400)
  t.state = 'payment_processed'
  expect(await hook(t, { eventId: 'same' })).toBe(200)
  expect(await hook(t, { eventId: 'same' })).toBe(200)
  await processEvents(w.app)
  // A late event says "submitted", but the state is read from the API, not from the event.
  expect(await hook({ ...t, state: 'payment_submitted' })).toBe(200)
  await processEvents(w.app)
  expect((await w.payout('R1')).status).toBe('paid')
  expect((await w.db.q('select count(*)::int as n from partner_events'))[0].n).toBe(2)
  expect((await w.db.q("select count(*)::int as n from journal where kind = 'settle'"))[0].n).toBe(1)
})

test('a lost webhook is replaced by the hourly check', async () => {
  const { w, bridge } = await setup()
  await w.approved([[1, 100, 'R1']])
  await dispatch(w.app)
  bridge.transfers[0].state = 'payment_processed'
  await syncOpen(w.app)
  expect((await w.payout('R1')).status).toBe('paid')
})

test('a lost answer is found by our reference, past the first page of the list', async () => {
  const { w, bridge } = await setup()
  await w.approved([[1, 100, 'R1']])
  bridge.dropAnswer = true
  await dispatch(w.app)
  const mine = bridge.transfers.pop()
  for (let i = 0; i < 150; i++) bridge.transfers.push({ ...mine, id: `other_${i}`, client_reference_id: null })
  bridge.transfers.push(mine)
  bridge.dropAnswer = false
  w.advance(30 * 3600_000)
  await dispatch(w.app)
  expect(await w.payout('R1')).toMatchObject({ status: 'accepted', partner_id: mine.id })
  expect(bridge.posts).toHaveLength(1)
})

test.each([
  [422, { code: 'invalid_parameters', message: 'bad address' }, 'failed'],
  [400, { code: 'not_truly_idempotent', message: 'key reused' }, 'review'],
  [401, { code: 'invalid_credentials' }, 'sending'],
  [429, {}, 'sending'],
  [503, {}, 'sending'],
])('answer %i becomes the right status', async (status, body, want) => {
  const { w, bridge } = await setup()
  await w.approved([[1, 100, 'R1']])
  bridge.reply = [status, body]
  await dispatch(w.app)
  expect((await w.payout('R1')).status).toBe(want)
})

test.each([
  ['awaiting_funds', 'accepted'], ['payment_submitted', 'sent'], ['in_review', 'review'], ['error', 'review'], ['a_new_state', 'review'],
  ['undeliverable', 'returning'], ['returned', 'returning'], ['refund_failed', 'returning'], ['refunded', 'returned'], ['canceled', 'returned'],
])('Bridge state %s', async (state, want) => {
  const { w, bridge } = await setup()
  await w.approved([[1, 100, 'R1']])
  await dispatch(w.app)
  bridge.transfers[0].state = state
  await syncOpen(w.app)
  expect((await w.payout('R1')).status).toBe(want)
})

test('addresses are screened through the sanctions API', async () => {
  const { chainalysisSanctions } = await import('../src/screening/index.ts')
  const api = (status: number, body: unknown) => chainalysisSanctions('k', (async (u: string, o: RequestInit) => {
    expect(u).toBe(`https://public.chainalysis.com/api/v1/address/${evm(1)}`)
    expect(new Headers(o.headers).get('x-api-key')).toBe('k')
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch)
  expect(await api(200, { identifications: [] }).check('base', evm(1))).toBe('clear')
  expect(await api(200, { identifications: [{ category: 'sanctions' }] }).check('base', evm(1))).toBe('sanctioned')
  await expect(api(403, {}).check('base', evm(1))).rejects.toThrow('403')
  await expect(api(200, {}).check('base', evm(1))).rejects.toThrow('cannot read')
})
