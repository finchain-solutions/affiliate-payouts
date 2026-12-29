import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { need, toJson, type Actor, type App } from './app.ts'
import { AppError, invalid, notFound } from './core/errors.ts'
import * as auth from './services/auth.ts'
import * as recipients from './services/recipients.ts'
import * as batches from './services/batches.ts'
import * as payouts from './services/payouts.ts'
import * as money from './services/money.ts'

type Env = { Variables: { actor: Actor; token: string } }
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/

/** The whole HTTP interface. It is a plain `Request -> Response` function, so the browser demo runs it without a server. */
export function createApi(app: App): Hono<Env> {
  const api = new Hono<Env>()
  const json = (c: Context, v: unknown, status = 200) => c.body(toJson(v), status as 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  const body = async (c: Context): Promise<any> => {
    const b = await c.req.json().catch(() => null)
    if (!b || typeof b !== 'object') throw invalid('Send a JSON object')
    return b
  }
  const done = (c: Context) => json(c, { ok: true })

  api.use(bodyLimit({ maxSize: 5 * 1024 * 1024, onError: () => { throw new AppError(413, 'too_large', 'The file is larger than 5 MB') } }))
  api.onError((e, c) => {
    if (e instanceof AppError) return json(c, { error: e.code, message: e.message }, e.status)
    console.error(e)
    return json(c, { error: 'internal', message: 'Something went wrong on our side. Reload the page before you try again.' }, 500)
  })
  api.notFound(c => json(c, { error: 'not_found', message: 'No such address' }, 404))

  // ---- open to everyone; protected by a signature, a password or a private link ----
  api.get('/health', async c => {
    await app.db.q('select 1')
    return done(c)
  })
  api.post('/webhooks/partner', async c => {
    await payouts.receiveWebhook(app, c.req.raw.headers, await c.req.text())
    return done(c)
  })
  api.post('/login', async c => {
    const b = await body(c)
    return json(c, await auth.login(app, b.email, b.password, b.code))
  })
  api.post('/setup/begin', async c => json(c, await auth.beginSetup(app, String((await body(c)).token))))
  api.post('/setup/finish', async c => {
    const b = await body(c)
    await auth.finishSetup(app, String(b.token), b.password, b.code)
    return done(c)
  })
  api.post('/wallet-form/open', async c => json(c, await recipients.walletForm(app, String((await body(c)).token))))
  api.post('/wallet-form/submit', async c => {
    const b = await body(c)
    return json(c, await recipients.submitWallet(app, String(b.token), b.network, b.address))
  })
  api.post('/wallet-form/confirm', async c => json(c, await recipients.confirmWallet(app, String((await body(c)).token))))

  // ---- signed in ----
  api.use(async (c, next) => {
    const token = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    if (!token) throw new AppError(401, 'signed_out', 'Sign in first')
    c.set('token', token)
    c.set('actor', await auth.authenticate(app, token))
    await next()
  })
  api.use('/:kind/:id/*', async (c, next) => {
    if (!UUID.test(c.req.param('id')) && c.req.param('kind') !== 'recipients' && c.req.param('kind') !== 'reports') throw notFound('Item')
    await next()
  })

  // Available to API tokens: prepare recipients and batches, read the result.
  api.post('/recipients', async c => {
    const b = await body(c)
    return json(c, await recipients.createRecipient(app, c.var.actor, { externalId: b.recipient_id, name: b.name, email: b.email, country: b.country }), 201)
  })
  api.post('/batches', async c => {
    const b = await body(c)
    const fromFile = typeof b.csv === 'string'
    const rows = fromFile ? batches.readAccruals(b.csv)
      : (Array.isArray(b.rows) ? b.rows : []).map((r: any, i: number) => ({ line: i + 1, recipient: r?.recipient_id, amount: r?.amount, reference: r?.reference, note: r?.note }))
    const out = await batches.createBatch(app, c.var.actor, b.name, rows, { partial: b.partial === true, source: c.var.actor.userId ? 'file' : 'api' })
    return json(c, out, out.id ? 201 : 422)
  })
  api.get('/payouts/:id', async c => json(c, await payouts.getPayout(app, c.var.actor, c.req.param('id'))))

  // Everything below is for people.
  api.use(async (c, next) => {
    if (!c.var.actor.userId) throw new AppError(403, 'forbidden', 'API tokens cannot do this')
    await next()
  })
  api.get('/me', c => json(c, { name: c.var.actor.name, roles: c.var.actor.roles }))
  api.post('/logout', async c => { await auth.logout(app, c.var.token); return done(c) })
  api.get('/overview', async c => json(c, await money.overview(app, c.var.actor)))

  api.get('/recipients', async c => json(c, await recipients.listRecipients(app, c.var.actor)))
  api.post('/recipients/import', async c => json(c, await recipients.importRecipients(app, c.var.actor, String((await body(c)).csv ?? ''))))
  api.post('/recipients/:id/form', async c => {
    if (!UUID.test(c.req.param('id'))) throw notFound('Recipient')
    return json(c, await recipients.resendForm(app, c.var.actor, c.req.param('id')))
  })
  api.post('/wallets/:id/reject', async c => { await recipients.rejectWallet(app, c.var.actor, c.req.param('id')); return done(c) })

  api.get('/batches', async c => json(c, await batches.listBatches(app, c.var.actor)))
  api.get('/batches/:id', async c => {
    if (!UUID.test(c.req.param('id'))) throw notFound('Batch')
    return json(c, await batches.getBatch(app, c.var.actor, c.req.param('id')))
  })
  api.post('/batches/:id/recheck', async c => {
    need(c.var.actor, 'operator', 'approver')
    await batches.getBatch(app, c.var.actor, c.req.param('id'))
    await batches.recheck(app, c.req.param('id'))
    return done(c)
  })
  api.post('/batches/:id/submit', async c => { await batches.submitBatch(app, c.var.actor, c.req.param('id')); return done(c) })
  api.post('/batches/:id/approve', async c => {
    const b = await body(c)
    await batches.approveBatch(app, c.var.actor, c.req.param('id'), String(b.hash), String(b.code))
    return done(c)
  })
  api.post('/batches/:id/return', async c => { await batches.returnBatch(app, c.var.actor, c.req.param('id'), (await body(c)).note); return done(c) })
  api.post('/batches/:id/cancel', async c => { await batches.cancelBatch(app, c.var.actor, c.req.param('id')); return done(c) })
  api.post('/batches/:id/pay-again', async c => json(c, await payouts.payAgain(app, c.var.actor, c.req.param('id'))))

  api.post('/payouts/:id/remove', async c => { await batches.removePayout(app, c.var.actor, c.req.param('id')); return done(c) })
  for (const [path, work] of Object.entries({
    'release-issues': batches.releaseIssues, cancel: payouts.cancelPayout, release: payouts.releaseHeld, 'not-sent': payouts.confirmNotSent,
  })) api.post(`/payouts/:id/${path}`, async c => { await work(app, c.var.actor, c.req.param('id')!, (await body(c)).note); return done(c) })

  api.post('/deposits', async c => { const b = await body(c); await money.recordDeposit(app, c.var.actor, b.amount, b.reference); return done(c) })
  api.post('/reconcile', async c => {
    need(c.var.actor, 'accountant', 'admin')
    return json(c, await money.reconcile(app, c.var.actor.orgId))
  })
  api.post('/pause', async c => { await money.stop(app, c.var.actor, (await body(c)).note); return done(c) })
  api.post('/resume', async c => { await money.resume(app, c.var.actor, (await body(c)).note); return done(c) })
  api.get('/reports/payouts', async c => json(c, await money.report(app, c.var.actor, c.req.query('from') ?? '', c.req.query('to') ?? '')))
  api.post('/limits', async c => { await money.setLimits(app, c.var.actor, await body(c)); return done(c) })

  api.get('/team', async c => {
    need(c.var.actor, 'admin')
    return json(c, {
      users: await app.db.q('select id, name, email, roles, disabled, password_hash is not null as ready from users where org_id = $1 order by name', [c.var.actor.orgId]),
      tokens: await app.db.q('select id, name, created_at from api_tokens where org_id = $1 and not revoked order by created_at', [c.var.actor.orgId]),
    })
  })
  api.post('/users', async c => { await auth.inviteUser(app, c.var.actor, await body(c)); return done(c) })
  api.post('/users/:id/disable', async c => { await auth.disableUser(app, c.var.actor, c.req.param('id')); return done(c) })
  api.post('/users/:id/reset', async c => { await auth.resetUser(app, c.var.actor, c.req.param('id')); return done(c) })
  api.post('/tokens', async c => json(c, await auth.createApiToken(app, c.var.actor, (await body(c)).name), 201))
  api.post('/tokens/:id/revoke', async c => { await auth.revokeApiToken(app, c.var.actor, c.req.param('id')); return done(c) })
  api.get('/audit', async c => json(c, await app.db.q('select id, at, actor, action, subject, data from audit where org_id = $1 order by id desc limit 300', [c.var.actor.orgId])))
  return api
}
