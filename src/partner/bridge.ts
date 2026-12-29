import { formatAmount, parseAmount } from '../core/money.ts'
import { sha256, unb64 } from '../core/crypto.ts'
import { PartnerDuplicate, PartnerRejected, type Partner, type Transfer, type TransferStatus } from './types.ts'

/** https://apidocs.bridge.xyz/platform/orchestration/transfers/transfer-states.md */
const STATES: Record<string, TransferStatus> = {
  awaiting_funds: 'accepted', funds_received: 'accepted',
  payment_submitted: 'sent', payment_processed: 'paid',
  in_review: 'review',
  // "Requires manual review": it does not say that the money came back, so it must not unlock a second payment.
  error: 'review',
  undeliverable: 'returning', returned: 'returning', refund_in_flight: 'returning',
  missing_return_policy: 'returning', refund_failed: 'returning',
  refunded: 'returned', canceled: 'returned',
}
const MAX_AGE = 10 * 60_000

export interface BridgeOptions { apiKey: string; webhookKey: string; url?: string; fetch?: typeof fetch }

export function bridgePartner({ apiKey, webhookKey, url = 'https://api.bridge.xyz', fetch: http = fetch }: BridgeOptions): Partner {
  async function call(method: string, path: string, body?: unknown, key?: string): Promise<any> {
    const res = await http(`${url}/v0${path}`, {
      method,
      headers: {
        'Api-Key': apiKey,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    if (res.ok) return res.json()
    const error = (await res.json().catch(() => ({}))) as { code?: string; message?: string }
    const text = `Bridge ${res.status} ${error.code ?? ''}: ${error.message ?? 'no details'}`
    if (/idempot|duplicate_record/i.test(`${error.code} ${error.message}`)) throw new PartnerDuplicate(text)
    // Wrong key, no permission, too many requests: our problem or a temporary one, not a verdict on this payout.
    if (res.status === 400 || res.status === 404 || res.status === 422) throw new PartnerRejected(text)
    throw new Error(text)
  }

  function toTransfer(t: any): Transfer {
    const fee = parseAmount(t.receipt?.developer_fee ?? t.developer_fee ?? '0')
    const amount = t.receipt?.final_amount ? parseAmount(t.receipt.final_amount) : parseAmount(t.amount) - fee
    return {
      id: t.id, reference: t.client_reference_id ?? null,
      // A state we do not know yet stops for a person instead of being guessed.
      status: STATES[t.state] ?? 'review', partnerState: t.state,
      amount, fee, address: t.destination?.to_address ?? null,
      txHash: t.receipt?.destination_tx_hash ?? null,
    }
  }

  return {
    name: 'Bridge',
    async send(account, r) {
      return toTransfer(await call('POST', '/transfers', {
        client_reference_id: r.payoutId,
        on_behalf_of: account.customer,
        // Bridge takes the fee out of the amount, so it goes on top: the recipient gets exactly what was approved.
        amount: formatAmount(r.amount + r.fee),
        developer_fee: formatAmount(r.fee),
        source: { payment_rail: 'bridge_wallet', currency: 'usdc', bridge_wallet_id: account.wallet },
        destination: { payment_rail: r.network, currency: 'usdc', to_address: r.address },
      }, r.payoutId))
    },
    get: async id => toTransfer(await call('GET', `/transfers/${encodeURIComponent(id)}`)),
    async list(account, since) {
      const out: Transfer[] = []
      let after = ''
      for (;;) {
        const query = new URLSearchParams({ limit: '100', updated_after_ms: String(since.getTime()), ...(after && { starting_after: after }) })
        const page = (await call('GET', `/customers/${encodeURIComponent(account.customer)}/transfers?${query}`)).data as any[]
        out.push(...page.map(toTransfer))
        if (page.length < 100) return out
        after = page.at(-1).id
      }
    },
    async balance(account) {
      const w = await call('GET', `/customers/${encodeURIComponent(account.customer)}/wallets/${encodeURIComponent(account.wallet)}`)
      return (w.balances as any[]).filter(b => b.currency === 'usdc').reduce((sum, b) => sum + parseAmount(b.balance), 0n)
    },
    async verifyWebhook(headers, raw, now) {
      const m = /^t=(\d+),v0=(.+)$/.exec(headers.get('x-webhook-signature') ?? '')
      if (!m) throw new Error('signature is missing')
      if (Math.abs(now.getTime() - Number(m[1])) > MAX_AGE) throw new Error('signature is too old')
      const der = unb64(webhookKey.replace(/-----[^-]+-----|\s/g, ''))
      const key = await crypto.subtle.importKey('spki', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
      // Bridge signs the digest, and signing hashes once more. Passing the plain text here would always fail.
      if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64(m[2]), await sha256(`${m[1]}.${raw}`))) throw new Error('signature does not match')
      const event = JSON.parse(raw)
      return { eventId: String(event.event_id), transferId: event.event_category === 'transfer' ? String(event.event_object_id) : null }
    },
  }
}
