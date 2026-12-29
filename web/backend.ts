export const DEMO = __DEMO__

export class ApiError extends Error {
  code: string
  data: any
  constructor(message: string, code: string, data: any) { super(message); this.code = code; this.data = data }
}
type Handler = (path: string, init: RequestInit) => Response | Promise<Response>
let handler: Handler = (path, init) => fetch(`api${path}`, init)
/** The demo puts the same API here, running inside the page. */
export const useHandler = (h: Handler) => { handler = h }

const KEY = 'session'
let token = DEMO ? '' : sessionStorage.getItem(KEY) ?? ''
export const signedIn = () => token !== ''
export function setToken(t: string) {
  token = t
  if (!DEMO) sessionStorage.setItem(KEY, t)
}

export async function call<T = any>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await handler(path, {
      method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError('The server does not answer. Check your connection and try again.', 'offline', null)
  }
  const data = await res.json().catch(() => null)
  if (res.ok) return data
  if (data?.error === 'signed_out' && token) { setToken(''); window.dispatchEvent(new Event('signed-out')) }
  throw new ApiError(data?.message ?? 'Something went wrong', data?.error ?? 'unknown', data)
}
export const get = <T = any>(path: string) => call<T>('GET', path)
export const send = <T = any>(path: string, body: unknown = {}) => call<T>('POST', path, body)
