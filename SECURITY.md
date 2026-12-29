# Security

## Report a problem

Please do not open a public issue. Use the [contact form](https://finchain-solutions.com/en/contact/) on our site.

## Who can do what

| Attacker has | Can | Cannot |
|---|---|---|
| Operator's account | Prepare a batch, invite recipients | Approve it, change a wallet without the recipient's email |
| Approver's password | Nothing without the one-time code | |
| Approver's account and phone | Approve a batch someone else prepared | Prepare a batch, change an address |
| Administrator's account | Create people with any role, change limits, start stopped payouts | Hide it: every action is logged |
| Tracker token | Add drafts and recipients | Submit, approve, see other data |
| Recipient's wallet link | Propose an address | Confirm it without access to the mailbox |
| Recipient's mailbox | Change the wallet | Do it at once: 24 hours pass and the managers see a warning |
| The whole server | Send instructions to the partner within the limits of its API key | Take funds by private key: there are none |

The administrator can create both an operator and an approver. Give this role to someone who does not work with payouts,
and look at the activity log. The last line is why limits should also be set at the partner.

## Before production

- Run behind HTTPS. Sessions use a bearer token kept in the browser tab for up to 8 hours; the server sends a strict
  Content Security Policy to protect it.
- Keep `APP_KEY`, the partner's key and the database password in a secret store. `APP_KEY` encrypts one-time-code secrets:
  if it is lost, everyone has to set up access again.
- Give the application a database user that does not own the tables, so that it cannot remove the triggers that protect the
  ledger and the log. The user that owns them runs `npm run setup`; the application then starts with `MIGRATE=off`.
- Limit requests per address on the reverse proxy. The application locks an account for 15 minutes after 5 wrong attempts,
  which also means that a stranger who knows an email can keep that person out.
- Set up alerts for the log lines that start with `job`, for stopped payouts, and for payouts in "Needs a person".
- Unsent letters with private links stay in the database until they are sent.

## Known limits

- Solana addresses have no checksum, so a typo can still look valid. The confirmation letter shows the full address.
- The sanctions check covers sanctions lists only, not other risks of an address.
