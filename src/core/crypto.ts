/** Only WebCrypto, so the same code runs in Node and in the browser demo. */
const enc = new TextEncoder()
type Bytes = Uint8Array<ArrayBuffer>

export const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
export const unb64 = (s: string): Bytes => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n))
export const randomToken = () => b64(random(32)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

export async function sha256(data: string | Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data))
}
export const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')
export const sha256hex = async (s: string) => hex(await sha256(s))

function same(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i % b.length]
  return diff === 0
}

// ---- passwords ----

const ROUNDS = 600_000
async function pbkdf2(password: string, salt: Bytes, iterations: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256))
}
export async function hashPassword(password: string, rounds = ROUNDS): Promise<string> {
  const salt = random(16)
  return `${rounds}.${b64(salt)}.${b64(await pbkdf2(password, salt, rounds))}`
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [rounds, salt, hash] = stored.split('.')
  return same(await pbkdf2(password, unb64(salt), Number(rounds)), unb64(hash))
}
/** Compared against when the account does not exist, so that a login takes the same time either way. */
export const NO_PASSWORD = `${ROUNDS}.${b64(new Uint8Array(16))}.${b64(new Uint8Array(32))}`

// ---- one-time codes (RFC 6238, SHA-1, 6 digits, 30 seconds: what authenticator apps expect) ----

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function newTotpSecret(): string {
  return [...random(32)].map(b => B32[b & 31]).join('')
}
function unb32(s: string): Bytes {
  let bits = ''
  for (const c of s) bits += B32.indexOf(c).toString(2).padStart(5, '0')
  return Uint8Array.from({ length: bits.length >> 3 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2))
}
export async function totpAt(secret: string, step: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', unb32(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const msg = new DataView(new ArrayBuffer(8))
  msg.setBigUint64(0, BigInt(step))
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, msg.buffer))
  const code = (mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}
export const totpStep = (now: Date) => Math.floor(now.getTime() / 30_000)

/** Returns the time step the code belongs to, or null. A step that was already used is refused. */
export async function verifyTotp(secret: string, code: string, now: Date, lastStep: number): Promise<number | null> {
  const current = totpStep(now)
  for (const step of [current, current - 1, current + 1]) {
    if (step > lastStep && same(enc.encode(await totpAt(secret, step)), enc.encode(code))) return step
  }
  return null
}

// ---- encryption of stored secrets ----

const aes = (key: Bytes, use: KeyUsage) => crypto.subtle.importKey('raw', key, 'AES-GCM', false, [use])
export async function seal(key: Bytes, text: string): Promise<string> {
  const iv = random(12)
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(key, 'encrypt'), enc.encode(text))
  return `${b64(iv)}.${b64(new Uint8Array(data))}`
}
export async function unseal(key: Bytes, sealed: string): Promise<string> {
  const [iv, data] = sealed.split('.')
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aes(key, 'decrypt'), unb64(data)))
}
