import type { Network } from './core/address.ts'
import { AppError } from './core/errors.ts'
import { formatAmount } from './core/money.ts'
import type { Db, Sql } from './db.ts'
import type { Partner } from './partner/types.ts'
import type { Screening } from './screening/index.ts'

/** Everything the services need from outside. Tests and the demo pass their own clock and partner. */
export interface App {
  db: Db
  partner: Partner
  screening: Screening
  now(): Date
  baseUrl: string
  networks: Network[]
  fee: { fixed: bigint; bps: bigint }
  /** 32 bytes that encrypt one-time-code secrets in the database. */
  key: Uint8Array<ArrayBuffer>
  passwordRounds?: number
  /** First pause before asking again about a payout without an answer. Has to be longer than a request can take. */
  retryMs?: number
}
export type Role = 'operator' | 'approver' | 'accountant' | 'admin'
export const ROLES: Role[] = ['operator', 'approver', 'accountant', 'admin']
/** `userId` is null for an API token: it can prepare a batch, but never submit or approve one. */
export interface Actor { userId: string | null; orgId: string; name: string; roles: Role[] }

export function need(actor: Actor, ...roles: Role[]): void {
  if (!roles.some(r => actor.roles.includes(r))) throw new AppError(403, 'forbidden', `This needs the role: ${roles.join(' or ')}`)
}

export async function audit(q: Sql, app: App, orgId: string, actor: Actor | 'system', action: string, subject: string, data: object = {}): Promise<void> {
  await q('insert into audit (org_id, at, actor, action, subject, data) values ($1, $2, $3, $4, $5, $6::jsonb)',
    [orgId, app.now(), actor === 'system' ? 'system' : actor.name, action, subject, toJson(data)])
}

/** The only bigints in the system are amounts of money, so they always leave as decimal strings. */
export function toJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? formatAmount(x) : x))
}
