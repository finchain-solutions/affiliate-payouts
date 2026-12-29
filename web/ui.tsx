import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { get } from './backend.ts'

/** Loads and keeps fresh. The last good data stays on screen while a reload fails. */
export function useData<T = any>(path: string | null, every = 0): { data: T | null; error: string; reload: () => Promise<void> } {
  const [state, set] = useState<{ path: string | null; data: T | null; error: string }>({ path: null, data: null, error: '' })
  const current = useRef(path)
  current.current = path
  const reload = useCallback(async () => {
    if (!path) return
    try {
      const data = await get<T>(path)
      if (current.current === path) set({ path, data, error: '' })
    } catch (e) {
      if (current.current === path) set(s => ({ path, data: s.path === path ? s.data : null, error: (e as Error).message }))
    }
  }, [path])
  useEffect(() => {
    void reload()
    if (!every) return
    const t = setInterval(() => { if (!document.hidden) void reload() }, every)
    return () => clearInterval(t)
  }, [reload, every])
  return { data: state.path === path ? state.data : null, error: state.error, reload }
}

/** Runs one action at a time and shows what went wrong next to the button that caused it. */
export function useAction(): { busy: boolean; error: string; run: (work: () => Promise<unknown>) => Promise<boolean>; clear: () => void } {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const lock = useRef(false)
  return {
    busy, error, clear: () => setError(''),
    async run(work) {
      if (lock.current) return false
      lock.current = true
      setBusy(true)
      setError('')
      try { await work(); return true } catch (e) { setError((e as Error).message); return false } finally { lock.current = false; setBusy(false) }
    },
  }
}

export const Problem = ({ text }: { text: string }) => (text ? <p className="problem" role="alert">{text}</p> : null)

export function money(v: string | null | undefined): string {
  if (v == null) return '–'
  const [i, f] = v.split('.')
  return `${i.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}.${f}`
}
export const Money = ({ v }: { v: string }) => <span className="num">{money(v)}</span>
export const when = (v: string | null) => (v ? new Date(v).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–')
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

const TONE: Record<string, [string, string]> = {
  draft: ['Draft', 'idle'], submitted: ['Waiting for approval', 'wait'], approved: ['Approved', 'good'], cancelled: ['Cancelled', 'idle'],
  queued: ['In the queue', 'wait'], held: ['On hold', 'bad'], sending: ['Sending, no answer yet', 'wait'], accepted: ['At the partner', 'wait'], sent: ['Sent, confirming', 'wait'],
  review: ['Needs a person', 'bad'], returning: ['Coming back', 'bad'], returned: ['Returned', 'bad'], failed: ['Not sent', 'bad'], paid: ['Paid', 'good'],
}
export const Status = ({ s }: { s: string }) => <span className={`status ${TONE[s]?.[1] ?? 'idle'}`}>{TONE[s]?.[0] ?? s}</span>

/** A button that first asks for a reason. The reason goes to the activity log. */
export function WithReason({ label, ask, onSend, quiet }: { label: string; ask: string; onSend: (note: string) => Promise<unknown>; quiet?: boolean }) {
  const [open, setOpen] = useState(false), [note, setNote] = useState('')
  const a = useAction()
  const submit = async (e: FormEvent) => { e.preventDefault(); if (await a.run(() => onSend(note))) { setOpen(false); setNote('') } }
  if (!open) return <button type="button" className={quiet ? 'link' : 'plain'} onClick={() => setOpen(true)}>{label}</button>
  return (
    <form className="reason" onSubmit={submit}>
      <label>{ask}<input autoFocus value={note} onChange={e => setNote(e.target.value)} /></label>
      <button disabled={a.busy || !note.trim()}>{label}</button>
      <button type="button" className="link" onClick={() => { setOpen(false); a.clear() }}>Back</button>
      <Problem text={a.error} />
    </form>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}
export function download(name: string, text: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
