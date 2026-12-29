import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Role } from '../src/app.ts'
import { get, send, setToken, signedIn } from './backend.ts'
import { Batch, Batches, type Me } from './batches.tsx'
import type { Demo } from './demo.ts'
import { Activity, Login, MoneyPage, Recipients, Setup, Team, WalletConfirm, WalletForm } from './pages.tsx'
import { Problem, useData, when, WithReason } from './ui.tsx'
import './styles.css'

const route = () => location.hash.replace(/^#\/?/, '').split('/')

function Site({ demo }: { demo: Demo | null }) {
  const [at, setAt] = useState(route), [me, setMe] = useState<Me | null>(null), [entry, setEntry] = useState(0)
  useEffect(() => {
    const go = () => { setAt(route()); window.scrollTo(0, 0) }
    const out = () => setMe(null)
    addEventListener('hashchange', go)
    addEventListener('signed-out', out)
    return () => { removeEventListener('hashchange', go); removeEventListener('signed-out', out) }
  }, [])
  useEffect(() => { if (signedIn()) get<Me>('/me').then(setMe, () => {}) }, [entry])
  const enter = async (role: Role) => { await demo!.enter(role); setMe(await get<Me>('/me')); setEntry(n => n + 1) }

  const [page, arg] = at
  const guest = page === 'setup' ? <Setup key={arg} token={arg} /> : page === 'wallet-form' ? <WalletForm key={arg} token={arg} /> : page === 'wallet-confirm' ? <WalletConfirm key={arg} token={arg} /> : null
  const admin = me?.roles.includes('admin')
  const tabs = [['batches', 'Batches'], ['recipients', 'Recipients'], ['money', 'Money'], ...(admin ? [['team', 'Team']] : []), ['activity', 'Activity']]
  const tab = tabs.some(t => t[0] === page) ? page : 'batches'
  return (
    <>
      {demo && <DemoBar demo={demo} me={me} enter={enter} />}
      {guest ? <main>{guest}</main> : !me ? <main>{demo ? null : <Login onDone={() => setEntry(n => n + 1)} />}</main> : (
        <>
          <nav aria-label="Sections">
            {tabs.map(([k, label]) => <a key={k} href={`#/${k}`} aria-current={tab === k ? 'page' : undefined}>{label}</a>)}
            {!demo && <span className="who">{me.name} <button className="link" onClick={async () => { await send('/logout').catch(() => {}); setToken(''); setMe(null) }}>Sign out</button></span>}
          </nav>
          <main key={`${me.name}`}>
            <Paused admin={!!admin} />
            {tab === 'batches' && (arg ? <Batch key={arg} id={arg} me={me} demo={demo} /> : <Batches me={me} demo={demo} />)}
            {tab === 'recipients' && <Recipients me={me} />}
            {tab === 'money' && <MoneyPage me={me} />}
            {tab === 'team' && <Team />}
            {tab === 'activity' && <Activity />}
          </main>
        </>
      )}
    </>
  )
}

function Paused({ admin }: { admin: boolean }) {
  const { data, reload } = useData('/overview', 3000)
  if (!data?.org.paused_reason) return null
  return <div className="problem"><strong>Payouts are stopped.</strong> {data.org.paused_reason}. {admin ? <WithReason label="Start payouts again" ask="What was wrong and how was it solved?" onSend={async note => { await send('/resume', { note }); await reload() }} /> : 'An administrator can start them again.'}</div>
}

function DemoBar({ demo, me, enter }: { demo: Demo; me: Me | null; enter: (r: Role) => Promise<void> }) {
  const [letters, setLetters] = useState<Awaited<ReturnType<Demo['letters']>> | null>(null), [role, setRole] = useState<Role>('operator'), [error, setError] = useState('')
  useEffect(() => { enter('operator').catch(e => setError(e.message)) }, [])
  return (
    <aside className="demo" aria-label="Demo controls">
      <p><strong>Demo.</strong> The whole service runs in this tab. The partner is simulated: no real money, no blockchain. Reload to start over.</p>
      <div className="demorow">
        <label>You are <select value={role} disabled={!me} onChange={async e => { const r = e.target.value as Role; setRole(r); await enter(r).catch(x => setError(x.message)) }}>
          {demo.people.map(p => <option key={p.role} value={p.role}>{p.name}, {p.role}</option>)}
        </select></label>
        <label>Connection to the partner <select onChange={e => demo.setOutage(e.target.value as never)}>
          <option value="none">works</option><option value="answer_lost">loses answers</option><option value="request_lost">is down</option>
        </select></label>
        <button className="plain" onClick={async () => { demo.addDay(); await enter(role) }}>Skip 24 hours</button>
        <button className="plain" aria-expanded={!!letters} onClick={async () => setLetters(letters ? null : await demo.letters())}>{letters ? 'Close letters' : 'Letters to recipients'}</button>
      </div>
      <Problem text={error} />
      {letters && <div className="letters">
        {!letters.length && <p>No letters yet.</p>}
        {letters.map(l => <details key={l.id}><summary>{l.recipient}: {l.subject} <small>{when(l.created_at as never)}</small></summary>
          <p>{l.body.split(/(\S+#\/\S+)/).map((part, i) => i % 2 ? <a key={i} href={`#${part.split('#')[1]}`} onClick={() => setLetters(null)}>Open the link</a> : part)}</p></details>)}
      </div>}
    </aside>
  )
}

const root = createRoot(document.getElementById('root')!)
const show = (demo: Demo | null) => root.render(<StrictMode><Site demo={demo} /></StrictMode>)
if (__DEMO__) {
  const boot = (percent: number) => root.render(<p className="boot">Starting the demo. It brings its own database, about 5 MB: {percent}%</p>)
  boot(0)
  import('./demo.ts').then(d => d.startDemo(boot)).then(show, e => {
    console.error(e)
    root.render(<p className="boot">The demo could not start. Reload the page to try again. If that does not help, use a current version of Chrome, Edge, Firefox or Safari.</p>)
  })
} else show(null)
