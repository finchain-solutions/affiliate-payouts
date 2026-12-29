import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import nodemailer from 'nodemailer'
import { createApi } from '../api.ts'
import { loadApp } from './config.ts'
import { startJobs } from './jobs.ts'

const { app, simulated, db } = await loadApp()

const smtp = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null
if (!smtp) console.warn('SMTP_URL is not set: letters are printed here instead of being sent')
const from = process.env.MAIL_FROM ?? 'payouts@localhost'
const send = async (to: string, subject: string, text: string) => {
  if (smtp) await smtp.sendMail({ from, to, subject, text })
  else console.log(`\n--- letter to ${to}: ${subject}\n${text}\n---`)
}

const web = new Hono()
web.use(secureHeaders({
  contentSecurityPolicy: { defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"] },
  referrerPolicy: 'no-referrer',
}))
web.route('/api', createApi(app))
web.use(serveStatic({ root: './dist' }))

const stopJobs = startJobs(app, { syncMs: simulated ? 1_500 : 3600_000, send })
const port = Number(process.env.PORT ?? 8080)
const server = serve({ fetch: web.fetch, port }, () => console.log(`Listening on ${app.baseUrl} with ${app.partner.name}`))

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => {
  server.close()
  await stopJobs()
  await db.close()
  process.exit(0)
})
