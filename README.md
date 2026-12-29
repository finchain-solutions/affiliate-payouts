# Affiliate payouts in USDC

Mass payouts for affiliate and partner networks: from the accruals in a tracker to a confirmed payment and a report that
matches the ledger to the last cent. A licensed partner holds and moves the money. This service prepares, checks, approves,
sends the instructions and keeps the books. It has no access to funds and stores no private keys.

**[Open the live demo](https://finchain-solutions.github.io/affiliate-payouts/)**: the whole service, database included,
runs in your browser tab. The payments are simulated. No registration.

![A batch of seven payouts: six paid, one returned](docs/payouts.jpg)

## Try this in the demo

1. As the **operator**, press "New batch" and load the example with mistakes. Send the good rows for approval.
2. Set the connection to the partner to **loses answers**. This is the moment when many systems pay twice.
3. As the **approver**, approve. Every payout stops at "Sending, no answer yet".
4. Set the connection back to **works**. The service asks the partner what happened, finds the transfers and sends nothing again.
5. One payout comes back. Send the recipient a new wallet link, open it under "Letters", skip 24 hours and pay again.
6. As the **accountant**, compare the books with the partner and download the report.

## What it does

| Step | Details |
|---|---|
| Import | CSV or API. Every bad row is listed with its line and reason |
| Recipients | Enter their own wallet through a private link and confirm it by email. A changed wallet waits 24 hours |
| Checks | Address checksum and network, sanctions, limits, shared wallets, similar payouts, repeated references |
| Approval | One person prepares, another approves with a one-time code. Any change cancels the request |
| Payout | USDC on Base, Solana or Polygon through a partner adapter |
| Books | Double-entry ledger that cannot be edited, daily reconciliation, CSV report, activity log |

## Rules the code does not break

- **No double payouts.** One accrual can have only one live or paid payout: a unique index in PostgreSQL, not a check in
  the code. A payout is marked as sent *before* the request leaves. Without an answer, the service first asks the partner.
  After 23 hours it stops and calls a person, because the partner forgets idempotency keys after 24.
- **Two people.** The author of a batch cannot approve it, even with both roles. The approver signs a fingerprint of the
  exact amounts and addresses.
- **Whole numbers only.** Amounts are integers in millionths of a USDC.
- **A webhook is only a hint.** The signature is checked and the status is read back from the partner. Lost, repeated and
  late events change nothing.
- **A difference stops payouts.** If the partner and the ledger disagree, nothing new leaves until a person has looked.
- **Silence is not a pass.** If the screening service does not answer, the payout waits.

## Run it yourself

With Docker:

```bash
export APP_KEY=$(openssl rand -base64 32)
docker compose up -d --build
docker compose exec app node src/server/setup.ts --name "My network" --email me@example.com
```

Open the printed link to set a password. Letters appear in `docker compose logs app` until you set `SMTP_URL`.

Without Docker you need Node.js 24 and PostgreSQL 15 or newer:

```bash
cp .env.example .env      # set DATABASE_URL and APP_KEY
npm ci && npm run build
npm run setup -- --name "My network" --email me@example.com
npm start
```

## API for a tracker

Create a token under "Team". A token can add recipients and drafts and read a payout. It cannot submit or approve.

```bash
curl https://payouts.example.com/api/batches -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Week 52", "rows": [{"recipient_id": "A-101", "amount": "840.00", "reference": "W52-A-101"}]}'
```

| Method | Purpose |
|---|---|
| `POST /api/recipients` | Add a recipient, get the link to the wallet form |
| `POST /api/batches` | Load accruals as a draft. With errors it answers 422 and the list, and saves nothing |
| `GET /api/payouts/{id}` | Status and transaction |
| `POST /api/batches/{id}/approve` | Approve. Only for a signed-in person with a one-time code |
| `POST /api/webhooks/partner` | Events from the partner |

## How it is built

TypeScript, PostgreSQL, [Hono](https://hono.dev), React. One application, no message broker: the queue is a table, so a
payout and its ledger entry are always saved together.

```
src/core       money, addresses, crypto, CSV, allowed status changes
src/services   recipients, batches, payouts, ledger, reconciliation, sign-in
src/partner    interface of a payment partner; Bridge; a simulated partner
src/screening  interface of an address check; Chainalysis sanctions API
src/server     HTTP server, jobs, settings
web            interface and the browser demo
```

A second partner or screening service is one new file. Requirements and decisions: [docs/SPEC.md](docs/SPEC.md)
([українською](docs/SPEC.uk.md)).

## What was checked, and what was not

- 53 automated tests, run in CI on PGlite and again on a PostgreSQL server. They cover every status change, 1,000 payouts
  with two workers and broken connections, forged and late webhooks, a crash in the middle of sending, and access between
  organizations.
- The Bridge adapter follows the [public documentation](https://apidocs.bridge.xyz) and was tested against our own
  imitation of that API. **It has not been run against Bridge itself, not even in its sandbox.** We are not affiliated with Bridge.
- The sanctions check was not run with a real key.
- **No real money has moved through this code, and there has been no independent security audit.**

This is a first version. Not included yet: a ready connector for a specific tracker, accounting integrations, payouts to
bank accounts, tax forms, an account for recipients.

## Before real money

1. Get written approval of your business model from the payment partner, and legal advice for your countries.
2. Run every scenario in the partner's sandbox, then a few payouts of a few dollars.
3. Order an independent security review. Read [SECURITY.md](SECURITY.md).

## Need this for your network?

FinChain Solutions builds payment, fintech and Web3 products. We can connect your tracker and payment partner and put this
into operation, or build a payout system around your process. [Tell us what you need](https://finchain-solutions.com).

## Licence

[AGPL-3.0](LICENSE). You may use and change it freely; if you offer a changed version as a service, publish your changes.
For a commercial licence without this condition, [contact us](https://finchain-solutions.com/en/contact/).
