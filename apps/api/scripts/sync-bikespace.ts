// Copies every BikeSpace report into the database once, then exits.
//
//   npm run sync:bikespace
import { loadConfig } from '../src/config'
import { openDb } from '../src/db'
import { readSyncStatus, startSync } from '../src/lib/sync'
import { newState } from '../src/router'
import { defaultServices } from '../src/services'

const config = loadConfig()
const { db, close } = await openDb(config)
const deps = { db, config, services: defaultServices(config), state: newState() }
await startSync(deps)
await deps.state.sync
const s = await readSyncStatus(deps)
console.log(s.status === 'failed' ? `Sync failed: ${s.error}` : `Synced: ${s.reportsAdded} new reports, ${s.reportsUpdated} updated.`)
await close()
