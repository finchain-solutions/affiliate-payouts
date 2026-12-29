export type PayoutStatus =
  | 'draft' | 'queued' | 'held' | 'sending' | 'accepted' | 'sent' | 'review' | 'returning'
  | 'paid' | 'returned' | 'failed' | 'cancelled'

/**
 * Every allowed move. Anything else is ignored, which is what makes late and repeated events harmless.
 * `sending` means the request may have left and the answer is unknown: it is never treated as "not sent".
 */
export const NEXT: Record<PayoutStatus, PayoutStatus[]> = {
  draft: ['queued', 'cancelled'],
  queued: ['sending', 'cancelled'],
  held: ['queued', 'cancelled'],
  sending: ['queued', 'held', 'accepted', 'sent', 'review', 'returning', 'returned', 'paid', 'failed'],
  accepted: ['sent', 'review', 'returning', 'returned', 'paid'],
  sent: ['review', 'returning', 'returned', 'paid'],
  review: ['accepted', 'sent', 'returning', 'returned', 'paid', 'failed'],
  returning: ['review', 'returned'],
  paid: [], returned: [], failed: [], cancelled: [],
}
/** The partner knows about these and may still change them. */
export const OPEN: PayoutStatus[] = ['accepted', 'sent', 'review', 'returning']
/** The debt is still owed and the reference may be paid again in a new batch. */
export const REPAYABLE: PayoutStatus[] = ['returned', 'failed']
