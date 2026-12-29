# Requirements

[Українською](SPEC.uk.md)

## The problem

A partner network pays 50 to 500 affiliates in several countries every week or twice a month. Accruals sit in a tracker,
wallets in a spreadsheet, approval in a chat. The usual results: the same accrual paid twice, money sent to a replaced
wallet, dozens of "where is my payout" questions, and days of manual matching for the accountant.

## Who uses it

| Role | Needs |
|---|---|
| Operator | Load accruals, see mistakes at once, send a clean batch for approval |
| Approver | See exactly what will be paid, decide on risky cases, approve with a one-time code |
| Accountant | Record deposits, compare with the partner, get a report |
| Administrator | People, limits, tracker tokens |
| Recipient | Enter and confirm a wallet without an account |

## First version

| Function | Done when | Where it is checked |
|---|---|---|
| Import | 500 rows load, every bad row is listed | `tests/batches.test.ts` |
| Wallet form | An address works only after confirmation by email; a change waits 24 hours | `tests/batches.test.ts` |
| Batch | One payout cannot be made twice | `tests/batches.test.ts`, `tests/payouts.test.ts` |
| Approval | The author cannot approve; any change cancels the request | `tests/batches.test.ts` |
| Address check | A risky payout stops until a person decides; a sanctioned one cannot be paid | `tests/batches.test.ts` |
| Payout in USDC | The status always comes from the partner | `tests/payouts.test.ts`, `tests/bridge.test.ts` |
| Report | Its total equals what the ledger wrote off | `tests/payouts.test.ts` |

Not in this version: own stablecoin, custody of funds, advances, yield on balances. They need capital or licences.

## Statuses

| Ours | At Bridge | What the service does |
|---|---|---|
| `draft` | not created | Can be edited |
| `queued` | not created | Waits for money, the daily limit or the end of a pause |
| `held` | not created | The address failed the check right before sending. An approver decides |
| `sending` | unknown | The request may have left. Asks the partner before any repeat |
| `accepted` | `awaiting_funds`, `funds_received` | Waits |
| `sent` | `payment_submitted` | Waits for confirmation |
| `review` | `in_review`, `error`, any unknown state | Repeats nothing, asks for a person |
| `returning` | `undeliverable`, `returned`, `missing_return_policy`, `refund_in_flight`, `refund_failed` | Waits until the money is back |
| `returned` | `refunded`, `canceled` | The debt stays; can be paid again in a new batch |
| `failed` | refused | Nothing was sent; the debt stays |
| `paid` | `payment_processed` | Closes the debt, tells the recipient |
| `cancelled` | not created | Removes the debt |

Two decisions worth knowing. `error` is not treated as a return: the documentation says it needs a manual review and does not
say the money came back. And a payout can be repeated only after `refunded`, not at the first sign of a failure.

## Ledger

Six accounts, every entry adds up to zero, checked by the database.

| Event | Entry |
|---|---|
| Deposit | partner + / funding − |
| Approval | commissions + / owed − |
| Accepted by the partner | in transit + / partner − |
| Paid | owed +, fees + / in transit − |
| Returned | partner + / in transit − |
| Cancelled before sending | owed + / commissions − |

Paying a returned accrual again does not add the debt a second time.

## Decisions

- **The queue is in PostgreSQL**, not in a broker. A payout, its ledger entry and its place in the queue are saved in one
  transaction. The volume, thousands of payouts a week, is far below what this handles.
- **The API is a plain function** from a request to a response. The same code answers on the server, in tests and in the demo.
- **Approval signs a fingerprint** (SHA-256) of identifiers, amounts, networks and addresses.
- **An approved payout goes to the approved address**, even if the wallet changes a minute later.

## Next

A connector for a specific tracker, a page for recipients, QuickBooks and Xero, bank payouts through the partner, outgoing
webhooks, a second payment partner.
