import type { Network } from '../core/address.ts'
import type { PayoutStatus } from '../core/states.ts'

export type TransferStatus = Extract<PayoutStatus, 'accepted' | 'sent' | 'review' | 'returning' | 'returned' | 'paid'>
/** One transfer as the partner sees it, in our terms. `amount` is what the recipient receives. */
export interface Transfer {
  id: string
  reference: string | null
  status: TransferStatus
  partnerState: string
  amount: bigint
  fee: bigint
  address: string | null
  txHash: string | null
}
export interface Account { customer: string; wallet: string }
export interface SendRequest { payoutId: string; amount: bigint; fee: bigint; network: Network; address: string }

/**
 * The licensed company that holds the money and makes the transfers. The rest of the code knows only this interface,
 * so a second partner is a new file, not a rewrite.
 */
export interface Partner {
  name: string
  send(account: Account, request: SendRequest): Promise<Transfer>
  get(transferId: string): Promise<Transfer>
  /** Every transfer changed since the given time. */
  list(account: Account, since: Date): Promise<Transfer[]>
  balance(account: Account): Promise<bigint>
  /** Checks the signature and returns which transfer changed. The state itself is always read back with `get`. */
  verifyWebhook(headers: Headers, rawBody: string, now: Date): Promise<{ eventId: string; transferId: string | null }>
}
/** The partner answered, and the answer is a clear no: nothing was created. Every other error means "unknown". */
export class PartnerRejected extends Error {}
/** The idempotency key was already used: a transfer may exist. */
export class PartnerDuplicate extends Error {}
