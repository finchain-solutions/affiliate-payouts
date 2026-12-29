import { keccak_256 } from '@noble/hashes/sha3.js'

export const NETWORKS = {
  base: { label: 'Base', kind: 'evm', tx: 'https://basescan.org/tx/', usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  polygon: { label: 'Polygon', kind: 'evm', tx: 'https://polygonscan.com/tx/', usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  solana: { label: 'Solana', kind: 'solana', tx: 'https://solscan.io/tx/', usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
} as const
export type Network = keyof typeof NETWORKS

export const isNetwork = (s: unknown): s is Network => typeof s === 'string' && Object.hasOwn(NETWORKS, s)

function checksum(address: string): string {
  const hex = address.slice(2).toLowerCase()
  const hash = keccak_256(new TextEncoder().encode(hex))
  return '0x' + [...hex].map((c, i) => ((hash[i >> 1] >> (i % 2 ? 0 : 4)) & 15) >= 8 ? c.toUpperCase() : c).join('')
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58Length(s: string): number {
  let n = 0n
  for (const c of s) {
    const i = B58.indexOf(c)
    if (i < 0) return -1
    n = n * 58n + BigInt(i)
  }
  let bytes = 0
  for (; n > 0n; n >>= 8n) bytes++
  return bytes + (/^1*/.exec(s)![0].length)
}

/** Returns the address in its canonical form or throws a message the recipient can act on. */
export function normalizeAddress(network: Network, input: string): string {
  const a = input.trim()
  const { kind, label, usdc } = NETWORKS[network]
  let out = a
  if (kind === 'evm') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`This is not a ${label} address. It should start with 0x and have 42 characters.`)
    out = checksum(a)
    const mixed = /[a-f]/.test(a.slice(2)) && /[A-F]/.test(a.slice(2))
    if (mixed && out !== a) throw new Error('This address contains a typo: its checksum does not match. Copy it again from your wallet.')
    if (/^0x0{38}/.test(a)) throw new Error('Nobody owns this address. Copy the address from your wallet.')
  } else {
    if (base58Length(a) !== 32) throw new Error(`This is not a ${label} address. Copy it again from your wallet.`)
    if (/^1+$/.test(a)) throw new Error('Nobody owns this address. Copy the address from your wallet.')
  }
  if (out === usdc) throw new Error('This is the address of the USDC token itself, not of a wallet. Money sent there would be lost.')
  return out
}

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
