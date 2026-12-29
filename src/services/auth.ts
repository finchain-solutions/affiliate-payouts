import { audit, need, ROLES, type Actor, type App, type Role } from '../app.ts'
import { AppError, conflict, invalid, notFound } from '../core/errors.ts'
import { hashPassword, newTotpSecret, NO_PASSWORD, randomToken, seal, sha256hex, unseal, verifyPassword, verifyTotp } from '../core/crypto.ts'
import { id, one, type Sql } from '../db.ts'
import { mail } from './mail.ts'

const SESSION = 8 * 3600_000
const LOCK_AFTER = 5
const LOCK_FOR = 15 * 60_000
const badLogin = () => new AppError(401, 'bad_login', 'Email, password or code is wrong')

export async function makeLink(q: Sql, app: App, kind: 'setup' | 'wallet_form' | 'wallet_confirm', subject: string, days: number): Promise<string> {
  const token = randomToken()
  await q('insert into links values ($1, $2, $3, $4)', [await sha256hex(token), kind, subject, new Date(app.now().getTime() + days * 86400_000)])
  return `${app.baseUrl}#/${kind.replace('_', '-')}/${token}`
}
export async function useLink(q: Sql, app: App, kind: string, token: string, consume: boolean): Promise<string> {
  const hash = await sha256hex(token)
  const link = await one(q('select * from links where token_hash = $1 and kind = $2 and used_at is null and expires_at > $3 for update', [hash, kind, app.now()]))
  if (!link) throw new AppError(404, 'link_expired', 'This link does not work any more. Ask for a new one.')
  if (consume) await q('update links set used_at = $2 where token_hash = $1', [hash, app.now()])
  return link.subject
}

export async function createOrganization(app: App, o: {
  name: string; email: string; admin: string; customer?: string; wallet?: string; kyb?: string
  minPayout: bigint; maxPayout: bigint; maxBatch: bigint; dailyLimit: bigint
}): Promise<{ orgId: string; setupLink: string }> {
  return app.db.tx(async q => {
    const orgId = id()
    await q(`insert into organizations (id, name, kyb_status, partner_customer, partner_wallet, min_payout, max_payout, max_batch, daily_limit, created_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [orgId, o.name, o.kyb ?? 'pending', o.customer ?? null, o.wallet ?? null, o.minPayout, o.maxPayout, o.maxBatch, o.dailyLimit, app.now()])
    const setupLink = await insertUser(q, app, orgId, { email: o.email, name: o.admin, roles: ['admin'] })
    return { orgId, setupLink }
  })
}

async function insertUser(q: Sql, app: App, orgId: string, u: { email: string; name: string; roles: Role[] }): Promise<string> {
  const email = u.email.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('The email address is not valid')
  if (!u.name?.trim()) throw invalid('Enter a name')
  if (!u.roles?.length || u.roles.some(r => !ROLES.includes(r))) throw invalid('Choose at least one role')
  const userId = id()
  const [row] = await q('insert into users (id, org_id, email, name, roles) values ($1, $2, $3, $4, $5) on conflict (email) do nothing returning id', [userId, orgId, email, u.name.trim(), u.roles])
  if (!row) throw conflict('email_taken', 'This email address is already in use')
  return makeLink(q, app, 'setup', userId, 3)
}

export async function inviteUser(app: App, actor: Actor, u: { email: string; name: string; roles: Role[] }): Promise<void> {
  need(actor, 'admin')
  await app.db.tx(async q => {
    const link = await insertUser(q, app, actor.orgId, u)
    await mail(q, app, u.email.trim(), 'Your access to payouts', `Set a password and connect an authenticator app:\n${link}\n\nThe link works for 3 days.`)
    await audit(q, app, actor.orgId, actor, 'user.invited', u.email.trim(), { roles: u.roles })
  })
}

export async function disableUser(app: App, actor: Actor, userId: string): Promise<void> {
  need(actor, 'admin')
  if (userId === actor.userId) throw invalid('You cannot disable your own account')
  await app.db.tx(async q => {
    const u = await one(q('update users set disabled = true where id = $1 and org_id = $2 returning email', [userId, actor.orgId]))
    if (!u) throw notFound('User')
    await q('delete from sessions where user_id = $1', [userId])
    await audit(q, app, actor.orgId, actor, 'user.disabled', u.email)
  })
}

/** First step of the setup page: shows the secret for the authenticator app. Repeating it makes a new secret. */
export async function beginSetup(app: App, token: string): Promise<{ email: string; secret: string }> {
  return app.db.tx(async q => {
    const userId = await useLink(q, app, 'setup', token, false)
    const secret = newTotpSecret()
    const [u] = await q('update users set totp_secret = $2 where id = $1 returning email', [userId, await seal(app.key, secret)])
    return { email: u.email, secret }
  })
}
export async function finishSetup(app: App, token: string, password: string, code: string): Promise<void> {
  if (typeof password !== 'string' || password.length < 12) throw invalid('Use a password of at least 12 characters')
  const hash = await hashPassword(password, app.passwordRounds)
  await app.db.tx(async q => {
    const userId = await useLink(q, app, 'setup', token, true)
    const [u] = await q('select * from users where id = $1 for update', [userId])
    if (!u.totp_secret) throw invalid('Open the link again to connect an authenticator app')
    if (await verifyTotp(await unseal(app.key, u.totp_secret), String(code), app.now(), 0) === null) throw invalid('The code does not match. Check the time on your phone and try the next code.')
    await q('update users set password_hash = $2 where id = $1', [userId, hash])
    await audit(q, app, u.org_id, 'system', 'user.ready', u.email)
  })
}

async function failed(app: App, userId: string): Promise<void> {
  await app.db.q(`update users set failures = case when failures + 1 >= $2 then 0 else failures + 1 end,
    locked_until = case when failures + 1 >= $2 then $3::timestamptz else locked_until end where id = $1`,
    [userId, LOCK_AFTER, new Date(app.now().getTime() + LOCK_FOR)])
}

export async function login(app: App, email: string, password: string, code: string): Promise<{ token: string }> {
  const u = await one(app.db.q('select * from users where email = $1 and not disabled', [String(email).trim().toLowerCase()]))
  if (u?.locked_until > app.now()) throw new AppError(429, 'locked', 'Too many wrong attempts. Try again in 15 minutes.')
  const passwordOk = await verifyPassword(String(password), u?.password_hash ?? NO_PASSWORD)
  if (!u?.password_hash) throw badLogin()
  const step = passwordOk ? await verifyTotp(await unseal(app.key, u.totp_secret), String(code), app.now(), u.login_step) : null
  if (step === null) {
    await failed(app, u.id)
    throw badLogin()
  }
  const token = randomToken()
  await app.db.tx(async q => {
    // Guarded by the step, so two simultaneous logins cannot use the same code.
    const [ok] = await q('update users set login_step = $2, failures = 0 where id = $1 and login_step < $2 returning id', [u.id, step])
    if (!ok) throw badLogin()
    await q('delete from sessions where expires_at < $1', [app.now()])
    await q('insert into sessions values ($1, $2, $3)', [await sha256hex(token), u.id, new Date(app.now().getTime() + SESSION)])
    await audit(q, app, u.org_id, { userId: u.id, orgId: u.org_id, name: u.name, roles: u.roles }, 'user.login', u.email)
  })
  return { token }
}
export async function logout(app: App, token: string): Promise<void> {
  await app.db.q('delete from sessions where token_hash = $1', [await sha256hex(token)])
}

export async function authenticate(app: App, token: string): Promise<Actor> {
  const hash = await sha256hex(token)
  if (token.startsWith('api_')) {
    const t = await one(app.db.q('select * from api_tokens where token_hash = $1 and not revoked', [hash]))
    if (t) return { userId: null, orgId: t.org_id, name: `API: ${t.name}`, roles: [] }
  } else {
    const u = await one(app.db.q('select u.* from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > $2 and not u.disabled', [hash, app.now()]))
    if (u) return { userId: u.id, orgId: u.org_id, name: u.name, roles: u.roles }
  }
  throw new AppError(401, 'signed_out', 'Sign in again')
}

/** A fresh one-time code for one approval. Runs inside the approval: if the approval fails, the code is not spent. */
export async function confirmWithCode(q: Sql, app: App, actor: Actor, code: string): Promise<void> {
  const u = await one(q('select * from users where id = $1 for update', [actor.userId]))
  if (!u) throw new AppError(403, 'forbidden', 'Only a person can approve')
  if (u.locked_until > app.now()) throw new AppError(429, 'locked', 'Too many wrong attempts. Try again in 15 minutes.')
  const step = await verifyTotp(await unseal(app.key, u.totp_secret), String(code), app.now(), u.approve_step)
  if (step === null) throw new WrongCode()
  await q('update users set approve_step = $2, failures = 0 where id = $1', [u.id, step])
}
export class WrongCode extends AppError {
  constructor() { super(400, 'wrong_code', 'The code is wrong or was already used. Wait for the next one.') }
}
/** Counts wrong codes even though the transaction they happened in was rolled back. */
export async function countingWrongCodes<T>(app: App, actor: Actor, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (e instanceof WrongCode && actor.userId) await failed(app, actor.userId)
    throw e
  }
}

export async function createApiToken(app: App, actor: Actor, name: string): Promise<{ token: string }> {
  need(actor, 'admin')
  if (!name?.trim()) throw invalid('Give the token a name')
  const token = `api_${randomToken()}`
  await app.db.tx(async q => {
    await q('insert into api_tokens (id, token_hash, org_id, name, created_at) values ($1, $2, $3, $4, $5)', [id(), await sha256hex(token), actor.orgId, name.trim(), app.now()])
    await audit(q, app, actor.orgId, actor, 'token.created', name.trim())
  })
  return { token }
}
export async function revokeApiToken(app: App, actor: Actor, tokenId: string): Promise<void> {
  need(actor, 'admin')
  await app.db.tx(async q => {
    const t = await one(q('update api_tokens set revoked = true where id = $1 and org_id = $2 returning name', [tokenId, actor.orgId]))
    if (!t) throw notFound('Token')
    await audit(q, app, actor.orgId, actor, 'token.revoked', t.name)
  })
}

/** Lost phone or forgotten password: the old ones stop working at once and a new setup link goes out. */
export async function resetUser(app: App, actor: Actor, userId: string): Promise<void> {
  need(actor, 'admin')
  await app.db.tx(async q => {
    const u = await one(q('update users set password_hash = null, totp_secret = null where id = $1 and org_id = $2 and not disabled returning email', [userId, actor.orgId]))
    if (!u) throw notFound('User')
    await q('delete from sessions where user_id = $1', [userId])
    await q("update links set used_at = $2 where subject = $1 and kind = 'setup' and used_at is null", [userId, app.now()])
    await mail(q, app, u.email, 'Set up your access again', `Set a new password and connect an authenticator app:\n${await makeLink(q, app, 'setup', userId, 3)}`)
    await audit(q, app, actor.orgId, actor, 'user.reset', u.email)
  })
}
