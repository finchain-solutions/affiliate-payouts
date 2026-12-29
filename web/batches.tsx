import { useState, type FormEvent } from 'react'
import { ApiError, get, send } from './backend.ts'
import type { Demo } from './demo.ts'
import { download, Field, money, Money, Problem, short, Status, useAction, useData, when, WithReason } from './ui.tsx'
import { NETWORKS, type Network } from '../src/core/address.ts'

export interface Me { name: string; roles: string[] }

export function Batches({ me, demo }: { me: Me; demo: Demo | null }) {
  const { data, error } = useData<any[]>('/batches', 3000)
  const [adding, setAdding] = useState(false)
  return (
    <>
      <header className="page">
        <h1>Batches</h1>
        {me.roles.includes('operator') && !adding && <button onClick={() => setAdding(true)}>New batch</button>}
      </header>
      {adding && <NewBatch demo={demo} onClose={() => setAdding(false)} />}
      <Problem text={error} />
      {data && !data.length && <p className="empty">No batches yet. An operator loads a file with accruals to start one.</p>}
      {data && data.length > 0 && (
        <div className="scroll"><table>
          <thead><tr><th>Batch</th><th>Status</th><th className="r">Payouts</th><th className="r">Total, USDC</th><th>Created</th></tr></thead>
          <tbody>{data.map(b => (
            <tr key={b.id}>
              <td><a href={`#/batches/${b.id}`}>{b.name}</a>{b.source === 'api' && <small> from the tracker</small>}</td>
              <td><Status s={b.status} />{b.status === 'approved' && <small> {b.paid} of {b.rows} paid</small>}{b.attention > 0 && <small className="warn"> {b.attention} need attention</small>}</td>
              <td className="r num">{b.rows}</td><td className="r"><Money v={b.total} /></td><td>{when(b.created_at)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  )
}

function NewBatch({ demo, onClose }: { demo: Demo | null; onClose: () => void }) {
  const [name, setName] = useState(''), [csv, setCsv] = useState('')
  const [bad, setBad] = useState<{ accepted: number; errors: { line: number; message: string }[] } | null>(null)
  const a = useAction()
  const load = (partial: boolean) => a.run(async () => {
    try {
      const r = await send('/batches', { name, csv, partial })
      location.hash = `#/batches/${r.id}`
    } catch (e) {
      const d = (e as ApiError).data
      if (d?.errors) setBad(d)
      else throw e
    }
  })
  const edit = (text: string) => { setCsv(text); setBad(null) }
  return (
    <form className="panel" onSubmit={(e: FormEvent) => { e.preventDefault(); void load(false) }}>
      <h2>New batch</h2>
      <Field label="Name"><input required value={name} onChange={e => setName(e.target.value)} placeholder="December" /></Field>
      <Field label="CSV file" hint="Columns: recipient_id, amount, reference, note. The reference is the ID of the accrual in your tracker: it can be paid only once.">
        <input type="file" accept=".csv,text/csv" onChange={async e => { const f = e.target.files?.[0]; if (f) edit(await f.text()) }} />
      </Field>
      <Field label="or paste the rows"><textarea rows={7} value={csv} onChange={e => edit(e.target.value)} spellCheck={false} /></Field>
      {bad && (
        <div className="problem" role="alert">
          <strong>{bad.errors.length} {bad.errors.length === 1 ? 'row has' : 'rows have'} errors. Nothing was loaded yet.</strong>
          <ul>{bad.errors.slice(0, 50).map((e, i) => <li key={i}>Line {e.line}: {e.message}</li>)}</ul>
          {bad.errors.length > 50 && <p>And {bad.errors.length - 50} more.</p>}
        </div>
      )}
      <Problem text={a.error} />
      <div className="actions">
        <button disabled={a.busy || !csv.trim()}>Check and load</button>
        {bad && bad.accepted > 0 && <button type="button" className="plain" disabled={a.busy} onClick={() => load(true)}>Load the {bad.accepted} good rows</button>}
        {__DEMO__ && demo && <button type="button" className="plain" onClick={async () => { const { EXAMPLE } = await import('./demo.ts'); setName(n => n || 'December'); edit(EXAMPLE) }}>Use an example with mistakes</button>}
        <button type="button" className="link" onClick={onClose}>Close</button>
      </div>
    </form>
  )
}

export function Batch({ id, me, demo }: { id: string; me: Me; demo: Demo | null }) {
  const { data: b, error, reload } = useData(`/batches/${id}`, 1500)
  const a = useAction()
  if (!b) return error ? <Problem text={error} /> : <p>Loading…</p>
  const operator = me.roles.includes('operator'), approver = me.roles.includes('approver')
  const act = (path: string, body?: unknown) => a.run(async () => { await send(path, body); await reload() })
  const rows = b.payouts.filter((p: any) => p.status !== 'cancelled' || b.status === 'cancelled')
  const removed = b.payouts.length - rows.length
  const count = (...s: string[]) => rows.filter((p: any) => s.includes(p.status)).length
  const repay = count('returned', 'failed')
  return (
    <>
      <p><a href="#/batches">Batches</a></p>
      <header className="page"><h1>{b.name}</h1><Status s={b.status} /></header>
      <dl className="facts">
        <div><dt>Payouts</dt><dd className="num">{rows.length}</dd></div>
        <div><dt>To recipients</dt><dd><Money v={b.total} /></dd></div>
        <div><dt>Fees</dt><dd><Money v={b.fees} /></dd></div>
        {b.status === 'approved' && <div><dt>Paid</dt><dd className="num">{count('paid')} of {rows.length}</dd></div>}
        {b.submitted_name && <div><dt>Submitted by</dt><dd>{b.submitted_name}</dd></div>}
        {b.approved_name && <div><dt>Approved by</dt><dd>{b.approved_name}, {when(b.approved_at)}</dd></div>}
      </dl>
      {b.return_note && b.status === 'draft' && <p className="note"><strong>Returned by the approver:</strong> {b.return_note}</p>}
      {b.status === 'draft' && b.open > 0 && <p className="note">{b.open} {b.open === 1 ? 'payout needs' : 'payouts need'} attention. Fix or remove {b.open === 1 ? 'it' : 'them'}, or ask an approver to decide.</p>}
      <Problem text={a.error} />

      {(b.status === 'draft' || b.status === 'submitted') && (
        <div className="actions">
          {operator && b.status === 'draft' && <button disabled={a.busy || b.open > 0 || !rows.length} onClick={() => act(`/batches/${id}/submit`)}>Send for approval</button>}
          {(operator || approver) && b.status === 'draft' && <button className="plain" disabled={a.busy} onClick={() => act(`/batches/${id}/recheck`)}>Check again</button>}
          {operator && <button className="link" disabled={a.busy} onClick={() => act(`/batches/${id}/cancel`)}>Cancel batch</button>}
          {operator && b.status === 'submitted' && <span className="hint">Another person with the approver role has to approve it.</span>}
        </div>
      )}
      {approver && b.status === 'submitted' && (b.mine
        ? <p className="note">You prepared this batch, so someone else has to approve it.</p>
        : <Approve b={b} rows={rows.length} demo={demo} reload={reload} />)}
      {operator && b.status === 'approved' && repay > 0 && (
        <div className="note">
          <p>{repay} {repay === 1 ? 'payout did' : 'payouts did'} not arrive and the money is back. Ask the recipient for a new wallet, then pay again: the new batch goes through the same checks.</p>
          <button disabled={a.busy} onClick={() => a.run(async () => { const r = await send(`/batches/${id}/pay-again`); location.hash = `#/batches/${r.id}` })}>Pay again in a new batch</button>
        </div>
      )}

      <div className="scroll"><table>
        <thead><tr><th>Recipient</th><th>Reference</th><th className="r">Amount</th><th>Goes to</th><th>Status</th></tr></thead>
        <tbody>{rows.map((p: any) => (
          <tr key={p.id}>
            <td>{p.recipient}<small>{p.external_id}</small></td>
            <td>{p.reference}<small>{p.note}</small></td>
            <td className="r"><Money v={p.amount} /></td>
            <td>{p.address ? <><span className="mono" title={p.address}>{short(p.address)}</span><small>{NETWORKS[p.network as Network].label}</small></> : '–'}</td>
            <td>
              {p.status !== 'draft' && <Status s={p.status} />}
              {p.status === 'draft' && !p.issues.length && <span className="status good">Checked</span>}
              {p.status === 'draft' && p.issues.map((i: any) => <p key={i.code} className={`issue ${p.released && i.level === 'review' ? 'info' : i.level}`}>{i.text}</p>)}
              {p.status === 'draft' && p.released && <small>Allowed by {p.released.by}: {p.released.note}</small>}
              {p.tx_hash && <small>{p.tx_hash.startsWith('simulated') ? `Transaction ${p.tx_hash}` : <a href={NETWORKS[p.network as Network].tx + p.tx_hash} target="_blank" rel="noreferrer">Transaction</a>}</small>}
              {p.last_error && p.status !== 'paid' && <small>{p.last_error}</small>}
              <div className="rowacts">
                {operator && p.status === 'draft' && p.issues.some((i: any) => i.level !== 'info') && <button className="link" onClick={() => act(`/payouts/${p.id}/remove`)}>Remove</button>}
                {approver && !b.mine && b.status === 'draft' && !p.released && p.issues.some((i: any) => i.level === 'review') && !p.issues.some((i: any) => i.level === 'block') &&
                  <WithReason quiet label="Allow" ask="Why is it fine?" onSend={async note => { await send(`/payouts/${p.id}/release-issues`, { note }); await reload() }} />}
                {approver && p.status === 'held' && <WithReason quiet label="Release" ask="Why is it fine?" onSend={async note => { await send(`/payouts/${p.id}/release`, { note }); await reload() }} />}
                {approver && (p.status === 'held' || p.status === 'queued') && <WithReason quiet label="Cancel payout" ask="Reason" onSend={async note => { await send(`/payouts/${p.id}/cancel`, { note }); await reload() }} />}
                {approver && p.status === 'review' && !p.partner_id && <WithReason quiet label="Confirm it was not sent" ask="Who confirmed this at the partner?" onSend={async note => { await send(`/payouts/${p.id}/not-sent`, { note }); await reload() }} />}
              </div>
            </td>
          </tr>
        ))}</tbody>
      </table></div>
      {removed > 0 && <p className="hint">{removed} removed from this batch.</p>}
    </>
  )
}

function Approve({ b, rows, demo, reload }: { b: any; rows: number; demo: Demo | null; reload: () => Promise<void> }) {
  // The fingerprint is taken once, when the panel opens: a later change must not slip under the same click.
  const [hash, setHash] = useState<string>(b.content_hash)
  const [code, setCode] = useState('')
  const a = useAction()
  if (hash !== b.content_hash) return <p className="note">The batch was changed while you were looking. <button className="link" onClick={() => setHash(b.content_hash)}>I have looked at the new version</button></p>
  return (
    <form className="panel" onSubmit={e => { e.preventDefault(); void a.run(async () => { await send(`/batches/${b.id}/approve`, { hash, code: code.trim() }); await reload() }) }}>
      <h2>Approve {money(b.total)} USDC to {rows} recipients?</h2>
      <p>You approve exactly the amounts and addresses below. Any change after this needs a new approval.</p>
      <Field label="Code from your authenticator app"><input required inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={e => setCode(e.target.value)} /></Field>
      <Problem text={a.error} />
      <div className="actions">
        <button disabled={a.busy}>Approve and pay</button>
        {demo && <button type="button" className="plain" onClick={async () => setCode(await demo.code())}>Fill in the demo code</button>}
        <WithReason label="Return to the operator" ask="What has to be fixed?" onSend={async note => { await send(`/batches/${b.id}/return`, { note }); await reload() }} />
      </div>
    </form>
  )
}

export function Reports() {
  const today = new Date().toISOString().slice(0, 10)
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`), [to, setTo] = useState(today)
  const [out, setOut] = useState<any>(null)
  const a = useAction()
  return (
    <section className="panel">
      <h2>Report for accounting</h2>
      <form className="inline" onSubmit={e => { e.preventDefault(); void a.run(async () => { setOut(await get(`/reports/payouts?from=${from}&to=${to}`)) }) }}>
        <Field label="From"><input type="date" value={from} onChange={e => setFrom(e.target.value)} /></Field>
        <Field label="To"><input type="date" value={to} onChange={e => setTo(e.target.value)} /></Field>
        <button disabled={a.busy}>Show</button>
      </form>
      <Problem text={a.error} />
      {out && <>
        <dl className="facts">
          <div><dt>Paid payouts</dt><dd className="num">{out.summary.payouts}</dd></div>
          <div><dt>To recipients</dt><dd><Money v={out.summary.paid} /></dd></div>
          <div><dt>Fees</dt><dd><Money v={out.summary.fees} /></dd></div>
          <div><dt>Total</dt><dd><Money v={out.summary.total} /></dd></div>
        </dl>
        <p>{out.summary.matches ? <span className="status good">Equal to the ledger</span> : <span className="status bad">The ledger shows {money(out.summary.ledger)}. Do not use this report.</span>}</p>
        <button className="plain" onClick={() => download(`payouts-${from}-${to}.csv`, out.csv)}>Download CSV</button>
      </>}
    </section>
  )
}
