import { isNetwork, type Network } from '../core/address.ts'
import { unb64 } from '../core/crypto.ts'
import { parseAmount } from '../core/money.ts'
import type { App } from '../app.ts'
import { migrate, type Db } from '../db.ts'
import { bridgePartner } from '../partner/bridge.ts'
import { simulatedPartner, type Simulated } from '../partner/simulated.ts'
import { chainalysisSanctions, listScreening } from '../screening/index.ts'
import { postgresDb } from './pg.ts'

function env(name: string, fallback?: string): string {
  const v = process.env[name] || fallback
  if (v === undefined) throw new Error(`Set ${name}. See .env.example`)
  return v
}

export async function loadApp(): Promise<{ app: App; simulated: Simulated | null; db: Db & { close(): Promise<void> } }> {
  const db = postgresDb(env('DATABASE_URL'))
  // Off when the application's database user does not own the tables. See SECURITY.md.
  if (process.env.MIGRATE !== 'off') await migrate(db)
  const key = unb64(env('APP_KEY'))
  if (key.length !== 32) throw new Error('APP_KEY must be 32 bytes in base64: openssl rand -base64 32')
  const networks = env('NETWORKS', 'base,solana').split(',').map(s => s.trim())
  if (!networks.every(isNetwork)) throw new Error('NETWORKS can contain base, polygon and solana')
  const now = () => new Date()

  const kind = env('PARTNER', 'simulated')
  if (kind !== 'simulated' && kind !== 'bridge') throw new Error('PARTNER must be simulated or bridge')
  const simulated = kind === 'simulated' ? await simulatedPartner(db, now) : null
  const partner = simulated ?? bridgePartner({ apiKey: env('BRIDGE_API_KEY'), webhookKey: env('BRIDGE_WEBHOOK_PUBLIC_KEY').replaceAll('\\n', '\n'), url: env('BRIDGE_URL', 'https://api.sandbox.bridge.xyz') })
  const screeningKey = process.env.CHAINALYSIS_API_KEY
  // Real money without screening is refused at the start, not discovered later.
  if (!screeningKey && !simulated) throw new Error('Set CHAINALYSIS_API_KEY: a real partner cannot be used without address screening')

  const app: App = {
    db, partner, now, key, networks: networks as Network[],
    screening: screeningKey ? chainalysisSanctions(screeningKey) : listScreening([]),
    baseUrl: env('BASE_URL', 'http://localhost:8080/').replace(/\/?$/, '/'),
    fee: { fixed: parseAmount(env('FEE_FIXED', '0.10')), bps: BigInt(env('FEE_BPS', '0')) },
  }
  return { app, simulated, db }
}
