import { parseArgs } from 'node:util'
import { parseAmount } from '../core/money.ts'
import { createOrganization } from '../services/auth.ts'
import { loadApp } from './config.ts'

/** Creates an organization and its first administrator, and prints the link that sets the password. */
const { values: v } = parseArgs({
  options: {
    name: { type: 'string' }, email: { type: 'string' }, admin: { type: 'string', default: 'Administrator' },
    customer: { type: 'string' }, wallet: { type: 'string' }, 'kyb-approved': { type: 'boolean', default: false },
  },
})
if (!v.name || !v.email) {
  console.error('Usage: npm run setup -- --name "Network Ltd" --email admin@example.com [--customer <partner customer id> --wallet <partner wallet id> --kyb-approved]')
  process.exit(1)
}
const { app, simulated, db } = await loadApp()
const customer = v.customer ?? (simulated ? 'demo' : undefined), wallet = v.wallet ?? (simulated ? `demo-${Date.now()}` : undefined)
const { setupLink } = await createOrganization(app, {
  name: v.name, email: v.email, admin: v.admin, customer, wallet, kyb: v['kyb-approved'] || simulated ? 'approved' : 'pending',
  minPayout: parseAmount('10'), maxPayout: parseAmount('5000'), maxBatch: parseAmount('50000'), dailyLimit: parseAmount('50000'),
})
if (simulated) await simulated.deposit({ customer: customer!, wallet: wallet! }, parseAmount('25000'))
console.log(`\nOpen this link within 3 days to set the password:\n${setupLink}\n`)
if (simulated) console.log('The simulated partner holds 25000.00 USDC for this organization. Record it under Money as a deposit.')
await db.close()
