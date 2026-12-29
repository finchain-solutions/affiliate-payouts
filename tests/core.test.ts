import { expect, test } from 'vitest'
import { normalizeAddress } from '../src/core/address.ts'
import { hashPassword, seal, totpAt, totpStep, unseal, verifyPassword, verifyTotp } from '../src/core/crypto.ts'
import { parseCsv, readTable, writeCsv } from '../src/core/csv.ts'
import { formatAmount, parseAmount } from '../src/core/money.ts'

test('amounts are exact and strict', () => {
  expect(parseAmount('0.1') + parseAmount('0.2')).toBe(parseAmount('0.3'))
  expect(parseAmount('999999999999.999999')).toBe(999999999999999999n)
  for (const [i, o] of [['5', '5.00'], ['0.123456', '0.123456'], ['1250.50', '1250.50'], ['0.0001', '0.0001']]) expect(formatAmount(parseAmount(i))).toBe(o)
  expect(formatAmount(-1_500_000n)).toBe('-1.50')
  for (const bad of ['', '-5', '1e3', '1,250.50', '1 000', '0.1234567', 'NaN', '.5', '5.']) expect(() => parseAmount(bad), bad).toThrow()
})

test('addresses: published EIP-55 examples, typos and the token contract', () => {
  const good = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
  expect(normalizeAddress('base', good.toLowerCase())).toBe(good)
  expect(normalizeAddress('base', ` ${good} `)).toBe(good)
  expect(() => normalizeAddress('base', good.replace('aA', 'AA'))).toThrow('typo')
  expect(() => normalizeAddress('base', '0x' + '0'.repeat(40))).toThrow('Nobody')
  expect(() => normalizeAddress('base', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913')).toThrow('token itself')
  const sol = '9kV3ZMehKVyxfHKCcaDLye3P9HHw2MP4jtQa2gKBUmCs'
  expect(normalizeAddress('solana', sol)).toBe(sol)
  expect(() => normalizeAddress('solana', good)).toThrow('Solana')
  expect(() => normalizeAddress('base', sol)).toThrow('Base')
  expect(() => normalizeAddress('solana', sol.slice(4))).toThrow()
})

test('one-time codes match RFC 6238 and work once', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // "12345678901234567890"
  expect(await totpAt(secret, totpStep(new Date(59_000)))).toBe('287082')
  expect(await totpAt(secret, totpStep(new Date(1111111109_000)))).toBe('081804')
  const now = new Date(1111111109_000), step = totpStep(now)
  expect(await verifyTotp(secret, '081804', now, 0)).toBe(step)
  expect(await verifyTotp(secret, '081804', now, step)).toBeNull()
  expect(await verifyTotp(secret, '000000', now, 0)).toBeNull()
})

test('passwords and sealed secrets', async () => {
  const h = await hashPassword('correct horse', 1000)
  expect(await verifyPassword('correct horse', h)).toBe(true)
  expect(await verifyPassword('correct horsf', h)).toBe(false)
  const key = new Uint8Array(32).fill(1), sealed = await seal(key, 'SECRET')
  expect(sealed).not.toContain('SECRET')
  expect(await unseal(key, sealed)).toBe('SECRET')
  await expect(unseal(new Uint8Array(32).fill(2), sealed)).rejects.toThrow()
})

test('CSV in: quotes, semicolons, BOM, line numbers', () => {
  expect(parseCsv('a,b\r\n"x, ""y""","line\nbreak"\r\n\r\nlast,1').map(r => [r.line, ...r.cells])).toEqual([[1, 'a', 'b'], [2, 'x, "y"', 'line\nbreak'], [5, 'last', '1']])
  expect(readTable('\uFEFFAffiliate ID;Amount\nA1;5', { who: ['affiliate_id'], amount: ['amount'] })).toEqual([{ line: 2, who: 'A1', amount: '5' }])
  expect(() => readTable('x,y\n1,2', { amount: ['amount'] })).toThrow('"amount" is missing')
  expect(() => parseCsv('a\n"open')).toThrow('never closed')
})
test('CSV out: a name cannot run as a spreadsheet formula', () => {
  expect(writeCsv([['=HYPERLINK("x")', '-5.00', '+1', 'a,b', null]])).toBe(`"'=HYPERLINK(""x"")",-5.00,'+1,"a,b",\r\n`)
})
