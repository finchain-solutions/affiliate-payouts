import type { Network } from '../core/address.ts'

/** `risk` can be released by a person with a reason. `sanctioned` cannot be released at all. */
export type Verdict = 'clear' | 'risk' | 'sanctioned'
/** Throws when the service gives no answer. The caller then stops the payout: silence is not a pass. */
export interface Screening { name: string; check(network: Network, address: string): Promise<Verdict> }

/** https://public.chainalysis.com: free check against sanctions lists only. It does not score other risks. */
export function chainalysisSanctions(apiKey: string, http: typeof fetch = fetch): Screening {
  return {
    name: 'Chainalysis sanctions API',
    async check(_network, address) {
      const res = await http(`https://public.chainalysis.com/api/v1/address/${encodeURIComponent(address)}`, {
        headers: { 'X-API-Key': apiKey, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`Screening service answered ${res.status}`)
      const body = (await res.json()) as { identifications?: unknown[] }
      if (!Array.isArray(body.identifications)) throw new Error('Screening service sent an answer we cannot read')
      return body.identifications.length ? 'sanctioned' : 'clear'
    },
  }
}

/** Fixed lists, for the demo and for tests. */
export function listScreening(sanctioned: string[], risky: string[] = []): Screening & { down: boolean } {
  return {
    name: 'Demo list', down: false,
    async check(_network, address) {
      if (this.down) throw new Error('Screening service does not answer')
      return sanctioned.includes(address) ? 'sanctioned' : risky.includes(address) ? 'risk' : 'clear'
    },
  }
}
