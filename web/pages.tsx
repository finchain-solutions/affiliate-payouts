import { useState } from 'react'
import { send, setToken } from './backend.ts'
import { Reports, type Me } from './batches.tsx'
import { Field, money, Money, Problem, short, useAction, useData, when, WithReason } from './ui.tsx'
import { NETWORKS, type Network } from '../src/core/address.ts'

export function Recipients({ me }: { me: Me }) {
  const { data, error, reload } = useData<any[]>('/recipients', 4000)
  const [mode, setMode] = useState<'' | 'one' | 'file'>(''), [done, setDone] = useState<any>(null)
  const [f, setF] = useState({ recipient_id: '', name: '', email: '', country: '' })
  const a = useAction()
  const operator = me.roles.includes('operator')
  return (
    <>
      <header className="page"><h1>Recipients</h1>
        {operator && !mode && <div className="actions"><button onClick={() => setMode('one')}>Add recipient</button><button className="plain" onClick={() => setMode('file')}>Import CSV</button></div>}
      </header>
      {mode === 'one' && (
        <form className="panel" onSubmit={e => { e.preventDefault(); void a.run(async () => { await send('/recipients', f); setMode(''); setF({ recipient_id: '', name: '', email: '', country: '' }); await reload() }) }}>
          <h2>Add recipient</h2>
          <p>They get a private link by email and enter their wallet themselves.</p>
          <div className="grid">
            <Field label="ID in your tracker"><input required value={f.recipient_id} onChange={e => setF({ ...f, recipient_id: e.target.value })} /></Field>
            <Field label="Name"><input required value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
            <Field label="Email"><input required type="email" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></Field>
            <Field label="Country code"><input required maxLength={2} placeholder="PL" value={f.country} onChange={e => setF({ ...f, country: e.target.value })} /></Field>
          </div>
          <Problem text={a.error} />
          <div className="actions"><button disabled={a.busy}>Add and send the link</button><button type="button" className="link" onClick={() => { setMode(''); a.clear() }}>Close</button></div>
        </form>
      )}
      {mode === 'file' && (
        <div className="panel">
          <h2>Import recipients</h2>
          <Field label="CSV file" hint="Columns: recipient_id, name, email, country. People who are already in the list are left as they are.">
            <input type="file" accept=".csv,text/csv" onChange={async e => { const file = e.target.files?.[0]; if (file) await a.run(async () => { setDone(await send('/recipients/import', { csv: await file.text() })); await reload() }) }} />
          </Field>
          <Problem text={a.error} />
          {done && <><p>Added {done.created}, already there {done.existing}, with errors {done.errors.length}.</p><ul>{done.errors.map((e: any) => <li key={e.line}>Line {e.line}: {e.message}</li>)}</ul></>}
          <button className="link" onClick={() => { setMode(''); setDone(null); a.clear() }}>Close</button>
        </div>
      )}
      <Problem text={error || (mode ? '' : a.error)} />
      {data && !data.length && <p className="empty">No recipients yet.</p>}
      {data && data.length > 0 && <div className="scroll"><table>
        <thead><tr><th>Recipient</th><th>Country</th><th>Wallet</th><th></th></tr></thead>
        <tbody>{data.map(r => (
          <tr key={r.id}>
            <td>{r.name}<small>{r.external_id}, {r.email}</small></td>
            <td>{r.country}</td>
            <td>
              {r.address ? <><span className="mono" title={r.address}>{short(r.address)}</span><small>{NETWORKS[r.network as Network].label}</small></> : <span className="status wait">No wallet yet</span>}
              {r.change_id && <p className="issue review">{r.change_active_from ? `Changes to ${short(r.change_address)} on ${when(r.change_active_from)}.` : `${short(r.change_address)} is waiting for confirmation by email.`}
                {(operator || me.roles.includes('approver')) && <> <button className="link" onClick={() => a.run(async () => { await send(`/wallets/${r.change_id}/reject`); await reload() })}>Stop this change</button></>}</p>}
            </td>
            <td className="r">{operator && <button className="link" onClick={() => a.run(async () => { await send(`/recipients/${r.id}/form`); await reload() })}>Send the wallet link again</button>}</td>
          </tr>
        ))}</tbody>
      </table></div>}
    </>
  )
}

export function MoneyPage({ me }: { me: Me }) {
  const { data: o, error, reload } = useData('/overview', 2500)
  const [amount, setAmount] = useState(''), [reference, setReference] = useState('')
  const a = useAction(), r = useAction()
  if (!o) return error ? <Problem text={error} /> : <p>Loading…</p>
  const accountant = me.roles.includes('accountant')
  return (
    <>
      <header className="page"><h1>Money</h1></header>
      <dl className="facts">
        <div><dt>Available at the partner</dt><dd><Money v={o.available} /></dd></div>
        <div><dt>Waiting in the queue</dt><dd><Money v={o.queued} /></dd></div>
        <div><dt>On the way</dt><dd><Money v={o.ledger.in_transit} /></dd></div>
        <div><dt>Owed to recipients</dt><dd>{money(o.ledger.owed.replace('-', ''))}</dd></div>
      </dl>
      {o.shortage !== '0.00' && <p className="note"><strong>{money(o.shortage)} USDC is missing.</strong> The queue pays what it can in order and waits for a deposit.</p>}
      <div className="columns">
        <section className="panel">
          <h2>Reconciliation</h2>
          <p>Compares every transfer and the balance with the partner. It runs every day by itself. A difference stops new payouts.</p>
          {(accountant || me.roles.includes('admin')) && <button className="plain" disabled={r.busy} onClick={() => r.run(async () => { await send('/reconcile'); await reload() })}>{r.busy ? 'Comparing…' : 'Compare now'}</button>}
          <Problem text={r.error} />
          <ul className="runs">{o.reconciliations.map((x: any) => (
            <li key={x.id}><span className={`status ${x.ok ? 'good' : 'bad'}`}>{x.ok ? 'No differences' : 'Differences'}</span> {when(x.at)}, partner balance {money(x.partner_balance)}
              {x.issues.map((i: any, n: number) => <p key={n} className={`issue ${i.level === 'error' ? 'block' : 'review'}`}>{i.text}</p>)}</li>
          ))}</ul>
        </section>
        {accountant && <section className="panel">
          <h2>Record a deposit</h2>
          <p>Enter what you sent to your account at the partner. The money itself never passes through this service.</p>
          <form onSubmit={e => { e.preventDefault(); void a.run(async () => { await send('/deposits', { amount, reference }); setAmount(''); setReference(''); await reload() }) }}>
            <Field label="Amount, USDC"><input required inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="10000.00" /></Field>
            <Field label="Transaction or bank reference"><input required value={reference} onChange={e => setReference(e.target.value)} /></Field>
            <Problem text={a.error} />
            <button disabled={a.busy}>Record deposit</button>
          </form>
        </section>}
      </div>
      {me.roles.some(x => ['accountant', 'admin', 'approver'].includes(x)) && <Reports />}
      {!o.org.paused_reason && me.roles.some(x => ['accountant', 'admin', 'approver'].includes(x)) && <WithReason label="Stop all payouts" ask="Reason" onSend={async note => { await send('/pause', { note }); await reload() }} />}
    </>
  )
}

export function Team() {
  const { data, error, reload } = useData('/team'), { data: o, reload: reloadOrg } = useData('/overview')
  const [u, setU] = useState({ name: '', email: '', roles: [] as string[] }), [token, setTokenText] = useState(''), [tokenName, setTokenName] = useState('')
  const a = useAction(), t = useAction(), l = useAction()
  if (!data || !o) return error ? <Problem text={error} /> : <p>Loading…</p>
  const LIMITS = { min_payout: 'Smallest payout', max_payout: 'Largest payout', max_batch: 'One batch', daily_limit: 'One day' }
  return (
    <>
      <header className="page"><h1>Team and settings</h1></header>
      <div className="scroll"><table>
        <thead><tr><th>Person</th><th>Roles</th><th></th></tr></thead>
        <tbody>{data.users.map((x: any) => (
          <tr key={x.id}><td>{x.name}<small>{x.email}</small></td>
            <td>{x.roles.join(', ')}{x.disabled ? <small>Access closed</small> : !x.ready && <small>Has not set a password yet</small>}</td>
            <td className="r">{!x.disabled && <><button className="link" onClick={() => a.run(async () => { await send(`/users/${x.id}/reset`); await reload() })}>Reset password and code</button> <button className="link" onClick={() => a.run(async () => { await send(`/users/${x.id}/disable`); await reload() })}>Close access</button></>}</td></tr>
        ))}</tbody>
      </table></div>
      <div className="columns">
        <form className="panel" onSubmit={e => { e.preventDefault(); void a.run(async () => { await send('/users', u); setU({ name: '', email: '', roles: [] }); await reload() }) }}>
          <h2>Invite a person</h2>
          <Field label="Name"><input required value={u.name} onChange={e => setU({ ...u, name: e.target.value })} /></Field>
          <Field label="Email"><input required type="email" value={u.email} onChange={e => setU({ ...u, email: e.target.value })} /></Field>
          <fieldset><legend>Roles</legend>{[['operator', 'prepares batches'], ['approver', 'approves them'], ['accountant', 'deposits and reports'], ['admin', 'people and limits']].map(([role, what]) => (
            <label key={role} className="check"><input type="checkbox" checked={u.roles.includes(role)} onChange={e => setU({ ...u, roles: e.target.checked ? [...u.roles, role] : u.roles.filter(r => r !== role) })} />{role}: {what}</label>
          ))}</fieldset>
          <Problem text={a.error} />
          <button disabled={a.busy}>Send invitation</button>
        </form>
        <form className="panel" key={JSON.stringify(o.org.max_payout + o.org.daily_limit)} onSubmit={e => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); void l.run(async () => { await send('/limits', f); await reloadOrg() }) }}>
          <h2>Limits, USDC</h2>
          {Object.entries(LIMITS).map(([k, label]) => <Field key={k} label={label}><input name={k} required inputMode="decimal" defaultValue={o.org[k]} /></Field>)}
          <Problem text={l.error} />
          <button disabled={l.busy}>Save limits</button>
        </form>
        <form className="panel" onSubmit={e => { e.preventDefault(); void t.run(async () => { setTokenText((await send('/tokens', { name: tokenName })).token); setTokenName(''); await reload() }) }}>
          <h2>Tokens for the tracker</h2>
          <p>A token can add recipients and drafts. It cannot submit or approve anything.</p>
          <ul>{data.tokens.map((x: any) => <li key={x.id}>{x.name}, {when(x.created_at)} <button type="button" className="link" onClick={() => t.run(async () => { await send(`/tokens/${x.id}/revoke`); await reload() })}>Revoke</button></li>)}</ul>
          <Field label="Name"><input required value={tokenName} onChange={e => setTokenName(e.target.value)} placeholder="Tracker" /></Field>
          <Problem text={t.error} />
          {token && <p className="note">Copy it now, it is shown once:<br /><code>{token}</code></p>}
          <button disabled={t.busy}>Create token</button>
        </form>
      </div>
    </>
  )
}

export function Activity() {
  const { data, error } = useData<any[]>('/audit', 4000)
  return (
    <>
      <header className="page"><h1>Activity</h1></header>
      <p>The database refuses to change or delete these rows.</p>
      <Problem text={error} />
      {data && <div className="scroll"><table>
        <thead><tr><th>Time</th><th>Who</th><th>What</th><th>About</th><th>Details</th></tr></thead>
        <tbody>{data.map(x => <tr key={x.id}><td className="nowrap">{when(x.at)}</td><td>{x.actor}</td><td>{x.action.replace('.', ': ').replaceAll('_', ' ')}</td><td>{x.subject}</td><td className="details">{Object.entries(x.data).filter(([, v]) => typeof v !== 'object').map(([k, v]) => `${k}: ${v}`).join(', ')}</td></tr>)}</tbody>
      </table></div>}
    </>
  )
}

export function Login({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ email: '', password: '', code: '' })
  const a = useAction()
  return (
    <form className="panel narrow" onSubmit={e => { e.preventDefault(); void a.run(async () => { setToken((await send('/login', f)).token); onDone() }) }}>
      <h1>Sign in</h1>
      <Field label="Email"><input required type="email" autoComplete="username" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></Field>
      <Field label="Password"><input required type="password" autoComplete="current-password" value={f.password} onChange={e => setF({ ...f, password: e.target.value })} /></Field>
      <Field label="Code from your authenticator app"><input required inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={f.code} onChange={e => setF({ ...f, code: e.target.value })} /></Field>
      <Problem text={a.error} />
      <button disabled={a.busy}>Sign in</button>
    </form>
  )
}

export function Setup({ token }: { token: string }) {
  const [s, setS] = useState<{ email: string; secret: string } | null>(null), [password, setPassword] = useState(''), [code, setCode] = useState(''), [ok, setOk] = useState(false)
  const a = useAction()
  if (ok) return <div className="panel narrow"><h1>Ready</h1><p>Your password and authenticator app are set.</p><a href="#/">Sign in</a></div>
  if (!s) return <div className="panel narrow"><h1>Set up your access</h1><p>You need an authenticator app on your phone.</p><Problem text={a.error} /><button disabled={a.busy} onClick={() => a.run(async () => setS(await send('/setup/begin', { token })))}>Start</button></div>
  return (
    <form className="panel narrow" onSubmit={e => { e.preventDefault(); void a.run(async () => { await send('/setup/finish', { token, password, code }); setOk(true) }) }}>
      <h1>Set up your access</h1>
      <p>Add an account in the authenticator app and enter this key:</p>
      <p><code>{s.secret.replace(/(.{4})/g, '$1 ')}</code></p>
      <p><a href={`otpauth://totp/Payouts:${encodeURIComponent(s.email)}?secret=${s.secret}&issuer=Payouts`}>Open in the app on this device</a></p>
      <Field label="New password" hint="At least 12 characters"><input required type="password" autoComplete="new-password" minLength={12} value={password} onChange={e => setPassword(e.target.value)} /></Field>
      <Field label="Code from the app"><input required inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value)} /></Field>
      <Problem text={a.error} />
      <button disabled={a.busy}>Save</button>
    </form>
  )
}

export function WalletForm({ token }: { token: string }) {
  const [f, setF] = useState<any>(null), [network, setNetwork] = useState(''), [address, setAddress] = useState(''), [sent, setSent] = useState('')
  const a = useAction()
  if (!f) return <div className="panel narrow"><h1>Your payout wallet</h1><Problem text={a.error} /><button disabled={a.busy} onClick={() => a.run(async () => { const x = await send('/wallet-form/open', { token }); setF(x); setNetwork(x.networks[0].id) })}>Continue</button></div>
  if (sent) return <div className="panel narrow"><h1>Check your email</h1><p>We sent a letter to {sent}. Compare the address in it with your wallet and confirm. Until then nothing changes.</p></div>
  return (
    <form className="panel narrow" onSubmit={e => { e.preventDefault(); void a.run(async () => setSent((await send('/wallet-form/submit', { token, network, address })).email)) }}>
      <h1>Where should {f.org} pay you?</h1>
      <p>Hello, {f.name}. Payouts come in USDC.</p>
      {f.current && <p className="note">Now: <span className="mono">{f.current.address}</span>. A new wallet starts working 24 hours after you confirm it.</p>}
      <Field label="Network" hint="Choose the network your wallet or exchange shows for USDC deposits. A wrong network can mean lost money."><select value={network} onChange={e => setNetwork(e.target.value)}>{f.networks.map((n: any) => <option key={n.id} value={n.id}>{n.label}</option>)}</select></Field>
      <Field label="Wallet address"><input required className="mono" value={address} onChange={e => setAddress(e.target.value)} spellCheck={false} autoComplete="off" /></Field>
      <Problem text={a.error} />
      <button disabled={a.busy}>Save the address</button>
      <p className="hint">We never ask for a seed phrase or a private key.</p>
    </form>
  )
}

export function WalletConfirm({ token }: { token: string }) {
  const [r, setR] = useState<any>(null)
  const a = useAction()
  if (r) return <div className="panel narrow"><h1>Confirmed</h1><p>{r.immediate ? 'Your next payout will go to this wallet.' : `The new wallet starts working on ${when(r.activeFrom)}. Until then payouts go to the old one.`}</p></div>
  return <div className="panel narrow"><h1>Confirm your wallet</h1><p>Compare the whole address in the letter with the one in your wallet app.</p><Problem text={a.error} /><button disabled={a.busy} onClick={() => a.run(async () => setR(await send('/wallet-form/confirm', { token })))}>The address is mine</button></div>
}
