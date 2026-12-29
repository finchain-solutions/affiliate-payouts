import { audit, need, type Actor, type App } from '../app.ts'
import { isNetwork, NETWORKS, normalizeAddress, shortAddress } from '../core/address.ts'
import { conflict, invalid, notFound } from '../core/errors.ts'
import { readTable } from '../core/csv.ts'
import { id, one, type Sql } from '../db.ts'
import { makeLink, useLink } from './auth.ts'
import { mail } from './mail.ts'

/** A changed wallet starts working a day later: time to notice if somebody else changed it. */
export const COOLING = 24 * 3600_000

export interface NewRecipient { externalId: string; name: string; email: string; country: string }

function check(r: NewRecipient): NewRecipient {
  const v = { externalId: String(r.externalId ?? '').trim(), name: String(r.name ?? '').trim(), email: String(r.email ?? '').trim().toLowerCase(), country: String(r.country ?? '').trim().toUpperCase() }
  if (!v.externalId || v.externalId.length > 100) throw invalid('Recipient ID is missing or too long')
  if (!v.name || v.name.length > 200) throw invalid('Name is missing or too long')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) throw invalid('Email address is not valid')
  if (!/^[A-Z]{2}$/.test(v.country)) throw invalid('Country must be a two-letter code, for example PL')
  return v
}

async function sendForm(q: Sql, app: App, orgId: string, recipientId: string, email: string): Promise<string> {
  const [org] = await q('select name from organizations where id = $1', [orgId])
  const link = await makeLink(q, app, 'wallet_form', recipientId, 14)
  await mail(q, app, email, `${org.name}: where should we send your payouts?`, `Add the wallet for your USDC payouts:\n${link}\n\nThe link works for 14 days. We never ask for a seed phrase or a private key.`)
  return link
}

export async function createRecipient(app: App, actor: Actor, input: NewRecipient): Promise<{ id: string; formLink: string }> {
  if (actor.userId) need(actor, 'operator')
  const r = check(input)
  return app.db.tx(async q => {
    const rid = id()
    const [row] = await q('insert into recipients values ($1, $2, $3, $4, $5, $6, $7) on conflict (org_id, external_id) do nothing returning id',
      [rid, actor.orgId, r.externalId, r.name, r.email, r.country, app.now()])
    if (!row) throw conflict('recipient_exists', `Recipient ${r.externalId} already exists`)
    const formLink = await sendForm(q, app, actor.orgId, rid, r.email)
    await audit(q, app, actor.orgId, actor, 'recipient.created', r.externalId, { email: r.email })
    return { id: rid, formLink }
  })
}

export async function importRecipients(app: App, actor: Actor, csv: string): Promise<{ created: number; existing: number; errors: { line: number; message: string }[] }> {
  need(actor, 'operator')
  let rows
  try {
    rows = readTable(csv, { externalId: ['recipient_id', 'affiliate_id', 'partner_id', 'id'], name: ['name'], email: ['email'], country: ['country'] })
  } catch (e) { throw invalid((e as Error).message) }
  const out = { created: 0, existing: 0, errors: [] as { line: number; message: string }[] }
  for (const r of rows) {
    try {
      await createRecipient(app, actor, r)
      out.created++
    } catch (e) {
      if ((e as any).code === 'recipient_exists') out.existing++
      else if ((e as any).code === 'invalid') out.errors.push({ line: r.line, message: (e as Error).message })
      else throw e
    }
  }
  return out
}

export async function resendForm(app: App, actor: Actor, recipientId: string): Promise<{ formLink: string }> {
  need(actor, 'operator')
  return app.db.tx(async q => {
    const r = await one(q('select * from recipients where id = $1 and org_id = $2', [recipientId, actor.orgId]))
    if (!r) throw notFound('Recipient')
    await audit(q, app, actor.orgId, actor, 'recipient.form_sent', r.external_id)
    return { formLink: await sendForm(q, app, actor.orgId, r.id, r.email) }
  })
}

/** The wallet that is in force right now, as a lateral join for `recipients r`. `$now` is the parameter number. */
export const currentWallet = (now: string) => `left join lateral (
  select * from wallets w where w.recipient_id = r.id and w.rejected_at is null and w.active_from <= ${now}
  order by w.active_from desc limit 1) cur on true`

export async function listRecipients(app: App, actor: Actor): Promise<any[]> {
  return app.db.q(`select r.id, r.external_id, r.name, r.email, r.country, cur.network, cur.address,
      nxt.id as change_id, nxt.network as change_network, nxt.address as change_address, nxt.active_from as change_active_from
    from recipients r ${currentWallet('$2')}
    left join lateral (select * from wallets w where w.recipient_id = r.id and w.rejected_at is null and (w.active_from is null or w.active_from > $2)
      order by w.created_at desc limit 1) nxt on true
    where r.org_id = $1 order by r.external_id`, [actor.orgId, app.now()])
}

export async function walletForm(app: App, token: string): Promise<any> {
  return app.db.tx(async q => {
    const rid = await useLink(q, app, 'wallet_form', token, false)
    const r = await one(q(`select r.name, o.name as org, cur.network, cur.address from recipients r join organizations o on o.id = r.org_id ${currentWallet('$2')} where r.id = $1`, [rid, app.now()]))
    return { name: r.name, org: r.org, current: r.address ? { network: r.network, address: shortAddress(r.address) } : null, networks: app.networks.map(n => ({ id: n, label: NETWORKS[n].label })) }
  })
}

/** Saves the address and asks for a confirmation by email: knowing the form link is not enough to redirect money. */
export async function submitWallet(app: App, token: string, network: string, address: string): Promise<{ email: string }> {
  if (!isNetwork(network) || !app.networks.includes(network)) throw invalid('Choose a network from the list')
  let clean: string
  try { clean = normalizeAddress(network, String(address)) } catch (e) { throw invalid((e as Error).message) }
  return app.db.tx(async q => {
    const rid = await useLink(q, app, 'wallet_form', token, false)
    const r = await one(q(`select r.*, cur.network, cur.address from recipients r ${currentWallet('$2')} where r.id = $1`, [rid, app.now()]))
    if (r.network === network && r.address === clean) throw invalid('This wallet is already in use for your payouts')
    await q('update wallets set rejected_at = $2 where recipient_id = $1 and active_from is null and rejected_at is null', [rid, app.now()])
    const wid = id()
    await q('insert into wallets (id, recipient_id, network, address, created_at) values ($1, $2, $3, $4, $5)', [wid, rid, network, clean, app.now()])
    const link = await makeLink(q, app, 'wallet_confirm', wid, 1)
    await mail(q, app, r.email, 'Confirm your payout wallet', `New wallet for your payouts:\n${NETWORKS[network].label}\n${clean}\n\nCompare it with the address in your wallet. If it matches, confirm:\n${link}\n\nIf you did not ask for this, do nothing and tell your manager.`)
    await audit(q, app, r.org_id, 'system', 'wallet.submitted', r.external_id, { network, address: clean })
    return { email: r.email.replace(/^(.).*(@.*)$/, '$1***$2') }
  })
}

export async function confirmWallet(app: App, token: string): Promise<{ activeFrom: Date; immediate: boolean }> {
  return app.db.tx(async q => {
    const wid = await useLink(q, app, 'wallet_confirm', token, true)
    const w = await one(q('select w.*, r.org_id, r.external_id, r.email from wallets w join recipients r on r.id = w.recipient_id where w.id = $1 for update of w', [wid]))
    if (w.rejected_at) throw invalid('This address was replaced or cancelled. Use the newest letter.')
    const had = await one(q('select 1 from wallets where recipient_id = $1 and active_from is not null and rejected_at is null limit 1', [w.recipient_id]))
    const activeFrom = new Date(app.now().getTime() + (had ? COOLING : 0))
    await q('update wallets set active_from = $2 where id = $1', [wid, activeFrom])
    if (had) await mail(q, app, w.email, 'Your payout wallet will change', `Payouts will go to ${w.address} from ${activeFrom.toUTCString()}.\nUntil then the old wallet is used. If this was not you, tell your manager now.`)
    await audit(q, app, w.org_id, 'system', had ? 'wallet.change_confirmed' : 'wallet.confirmed', w.external_id, { network: w.network, address: w.address, activeFrom })
    return { activeFrom, immediate: !had }
  })
}

export async function rejectWallet(app: App, actor: Actor, walletId: string): Promise<void> {
  need(actor, 'operator', 'approver')
  await app.db.tx(async q => {
    const w = await one(q(`update wallets w set rejected_at = $3 from recipients r where r.id = w.recipient_id and w.id = $1 and r.org_id = $2
      and w.rejected_at is null and (w.active_from is null or w.active_from > $3) returning r.external_id, w.address`, [walletId, actor.orgId, app.now()]))
    if (!w) throw conflict('too_late', 'This wallet is already in force or was cancelled')
    await audit(q, app, actor.orgId, actor, 'wallet.rejected', w.external_id, { address: w.address })
  })
}
