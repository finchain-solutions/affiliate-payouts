import { beforeEach, expect, test } from 'vitest'
import { createApi } from '../src/api.ts'
import { createApiToken, createOrganization } from '../src/services/auth.ts'
import { evm, m, world, type World } from './world.ts'

let w: World, api: ReturnType<typeof createApi>
beforeEach(async () => { w = await world(); api = createApi(w.app) })
async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await api.request(path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json() as any }
}
const enter = async (who: string) => (await call('POST', '/login', { email: `${who}@test.io`, password: w.password, code: await w.code(`${who}@test.io`) })).body.token as string

test('the whole path over HTTP: tracker token, operator, approver, accountant', async () => {
  const { token } = await createApiToken(w.app, w.admin, 'Tracker')
  const made = await call('POST', '/recipients', { recipient_id: 'A1', name: 'Marta', email: 'r1@aff.io', country: 'pl' }, token)
  expect(made.status).toBe(201)
  const form = made.body.formLink.split('/').at(-1)
  expect((await call('POST', '/wallet-form/submit', { token: form, network: 'base', address: evm(5) })).status).toBe(200)
  await call('POST', '/wallet-form/confirm', { token: await w.tokenFrom('r1@aff.io', 'wallet-confirm') })
  const batch = await call('POST', '/batches', { name: 'Week 9', rows: [{ recipient_id: 'A1', amount: '120.50', reference: 'W9-1' }] }, token)
  expect(batch.status).toBe(201)
  const at = `/batches/${batch.body.id}`
  expect((await call('POST', `${at}/submit`, {}, token)).status).toBe(403)

  const oleh = await enter('oleh'), petra = await enter('petra')
  expect((await call('POST', `${at}/submit`, {}, oleh)).status).toBe(200)
  const { content_hash: hash, total } = (await call('GET', at, undefined, petra)).body
  expect(total).toBe('120.50')
  expect((await call('POST', `${at}/approve`, { hash, code: await w.code('oleh@test.io') }, oleh)).status).toBe(403)
  expect((await call('POST', `${at}/approve`, { hash, code: await w.code('petra@test.io') }, petra)).status).toBe(200)
  await w.run()
  const id = (await w.payout('W9-1')).id
  expect((await call('GET', `/payouts/${id}`, undefined, token)).body).toMatchObject({ status: 'paid', amount: '120.50' })
  const report = await call('GET', '/reports/payouts?from=2027-03-01&to=2027-03-02', undefined, await enter('carl'))
  expect(report.body.summary).toMatchObject({ total: '120.60', matches: true })
})

test('without a session, or with a role that does not fit, nothing opens', async () => {
  for (const p of ['/me', '/batches', '/overview', '/audit', '/team', '/reports/payouts']) expect((await call('GET', p)).status, p).toBe(401)
  const oleh = await enter('oleh')
  for (const [p, b] of [['/deposits', { amount: '5', reference: 'x' }], ['/resume', { note: 'x' }], ['/users', {}], ['/tokens', { name: 'x' }], ['/limits', {}], ['/reconcile', {}]] as const) expect((await call('POST', p, b, oleh)).status, p).toBe(403)
  expect((await call('GET', '/team', undefined, oleh)).status).toBe(403)
  expect((await call('GET', '/batches/not-an-id', undefined, oleh)).status).toBe(404)
  await call('POST', '/logout', {}, oleh)
  expect((await call('GET', '/me', undefined, oleh)).status).toBe(401)
})

test('one organization cannot see or touch another', async () => {
  await w.recipient(1)
  const { id } = await w.draft([[1, 50, 'R1']])
  const p = await w.payout('R1')
  const other = await createOrganization(w.app, { name: 'Other', email: 'x@other.io', admin: 'X', minPayout: m(1), maxPayout: m(9), maxBatch: m(9), dailyLimit: m(9) })
  await w.db.q("update users set org_id = $1, roles = array['operator','approver','accountant','admin'] where email = 'oleh@test.io'", [other.orgId])
  const t = await enter('oleh')
  for (const [method, path] of [['GET', `/batches/${id}`], ['POST', `/batches/${id}/submit`], ['POST', `/batches/${id}/cancel`], ['POST', `/batches/${id}/recheck`], ['GET', `/payouts/${p.id}`], ['POST', `/payouts/${p.id}/remove`], ['POST', `/recipients/${p.recipient_id}/form`], ['POST', `/users/${w.petra.userId}/disable`]]) {
    expect((await call(method, path, method === 'POST' ? {} : undefined, t)).status, path).toBe(404)
  }
  expect((await call('POST', `/wallets/${p.wallet_id}/reject`, {}, t)).status).toBe(409)
  expect((await call('GET', '/batches', undefined, t)).body).toEqual([])
  expect((await call('GET', '/recipients', undefined, t)).body).toEqual([])
})

test('login: a code works once, five mistakes lock the account, a reset kills the session', async () => {
  const code = await w.code('oleh@test.io'), good = { email: 'oleh@test.io', password: w.password, code }
  const { token } = (await call('POST', '/login', good)).body
  expect((await call('POST', '/login', good)).status).toBe(401)
  // The reused code above was the first of five mistakes.
  w.advance(60_000)
  for (let i = 0; i < 4; i++) expect((await call('POST', '/login', { ...good, password: 'wrong' })).status).toBe(401)
  expect((await call('POST', '/login', { ...good, code: await w.code('oleh@test.io') })).status).toBe(429)
  w.advance(16 * 60_000)
  expect((await call('POST', '/login', { ...good, code: await w.code('oleh@test.io') })).status).toBe(200)
  const admin = await enter('admin')
  await call('POST', `/users/${w.oleh.userId}/reset`, {}, admin)
  expect((await call('GET', '/me', undefined, token)).status).toBe(401)
  w.advance(9 * 3600_000)
  expect((await call('GET', '/me', undefined, admin)).status).toBe(401)
})

test('secrets are not stored in the open and links stop working', async () => {
  const [u] = await w.db.q("select totp_secret, password_hash from users where email = 'oleh@test.io'")
  expect(u.totp_secret).toMatch(/\./)
  expect(u.password_hash).not.toContain(w.password)
  await w.recipient(1, null)
  const form = await w.tokenFrom('r1@aff.io', 'wallet-form')
  expect(JSON.stringify(await w.db.q('select * from links'))).not.toContain(form)
  expect((await call('POST', '/wallet-form/open', { token: form })).body).toMatchObject({ org: 'Northwind Partners', name: 'Affiliate 1' })
  w.advance(15 * 86400_000)
  expect((await call('POST', '/wallet-form/open', { token: form })).status).toBe(404)
  expect((await call('POST', '/setup/begin', { token: form })).status).toBe(404)
})
