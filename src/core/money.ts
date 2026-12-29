/** USDC has six decimals. Every amount in the system is a bigint of millionths; floats never touch money. */
const UNIT = 1_000_000n

export function parseAmount(input: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(input.trim())
  if (!m) throw new Error('Use a plain number with a dot and up to 6 decimals, for example 1250.50')
  return BigInt(m[1]) * UNIT + BigInt((m[2] ?? '').padEnd(6, '0'))
}

/** At least two decimals, more only when they carry value: 5.00, 0.123456 */
export function formatAmount(v: bigint): string {
  const abs = v < 0n ? -v : v
  const frac = (abs % UNIT).toString().padStart(6, '0').replace(/0{1,4}$/, '')
  return `${v < 0n ? '-' : ''}${abs / UNIT}.${frac}`
}
