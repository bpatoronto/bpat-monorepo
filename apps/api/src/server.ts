import { serve } from '@hono/node-server'
import { createApp } from './app'
import { loadConfig } from './config'
import { openDb } from './db'
import { publishDuePosts } from './lib/publish'
import { startSync } from './lib/sync'
import { newState } from './router'
import { defaultServices } from './services'

const config = loadConfig()
const { db } = await openDb(config)
const services = defaultServices(config)
const state = newState()
const deps = { db, config, services, state }
const { app } = createApp({ ...deps })

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`BPAT API on http://localhost:${info.port} (${config.databaseUrl ? 'Postgres' : `PGlite in ${config.pgliteDir}`})`)
  console.log(`Spec: http://localhost:${info.port}/openapi.yaml`)
})

// Background jobs. On a serverless host these would be scheduled functions instead.
const every = (ms: number, job: () => Promise<unknown>) =>
  setInterval(() => job().catch((e) => console.error('[job]', e)), ms)

every(60_000, () => publishDuePosts(deps))
every(60 * 60_000, () => startSync(deps))
startSync(deps).catch((e) => console.error('[sync]', e))
