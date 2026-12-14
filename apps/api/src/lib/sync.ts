import { eq, inArray } from 'drizzle-orm'
import { schema } from '../db'
import type { Deps } from '../router'
import { wardFor } from './geo'

const { reports, syncStatus } = schema
const NAME = 'bikespace'

async function setStatus(deps: Pick<Deps, 'db'>, values: Partial<typeof syncStatus.$inferInsert>) {
  await deps.db
    .insert(syncStatus)
    .values({ name: NAME, ...values })
    .onConflictDoUpdate({ target: syncStatus.name, set: values })
}

export async function readSyncStatus(deps: Pick<Deps, 'db'>) {
  const [row] = await deps.db.select().from(syncStatus).where(eq(syncStatus.name, NAME))
  return row ?? { name: NAME, status: 'idle', lastStartedAt: null, lastFinishedAt: null, reportsAdded: 0, reportsUpdated: 0, error: null }
}

/**
 * Starts copying every BikeSpace report into BPAT's database.
 * Returns false if a sync is already running. The sync itself carries on in the background;
 * deps.state.sync is its promise, for anyone who wants to wait for it.
 */
export async function startSync(deps: Deps): Promise<boolean> {
  if (deps.state.sync) return false
  // Claim the lock before the first await, so two requests at once can't both start a sync.
  const marked = setStatus(deps, { status: 'running', lastStartedAt: new Date(), error: null })
  deps.state.sync = marked
    .then(() => runSync(deps))
    .finally(() => {
      deps.state.sync = undefined
    })
  await marked
  return true
}

async function runSync(deps: Deps) {
  const { db } = deps
  try {
    const submissions = await deps.services.bikespace.fetchAll()
    const ids = submissions.map((s) => s.id)
    const existing = new Map<number, typeof reports.$inferSelect>()
    for (let i = 0; i < ids.length; i += 1000) {
      for (const r of await db.select().from(reports).where(inArray(reports.id, ids.slice(i, i + 1000)))) existing.set(r.id, r)
    }

    const fresh: (typeof reports.$inferInsert)[] = []
    let updated = 0
    for (const s of submissions) {
      const values = {
        lat: s.latitude,
        lng: s.longitude,
        issues: s.issues,
        parkingDuration: s.parking_duration,
        parkingTime: new Date(s.parking_time),
        comments: s.comments ?? '',
      }
      const old = existing.get(s.id)
      if (!old) {
        fresh.push({ id: s.id, ward: await wardFor(deps, s.latitude, s.longitude), ...values })
      } else if (
        old.lat !== values.lat ||
        old.lng !== values.lng ||
        old.comments !== values.comments ||
        old.parkingDuration !== values.parkingDuration ||
        JSON.stringify(old.issues) !== JSON.stringify(values.issues) ||
        old.parkingTime.getTime() !== values.parkingTime.getTime()
      ) {
        await db
          .update(reports)
          .set({ ...values, ward: await wardFor(deps, values.lat, values.lng), syncedAt: new Date() })
          .where(eq(reports.id, s.id))
        updated++
      }
    }
    for (let i = 0; i < fresh.length; i += 500) await db.insert(reports).values(fresh.slice(i, i + 500))

    await setStatus(deps, { status: 'idle', lastFinishedAt: new Date(), reportsAdded: fresh.length, reportsUpdated: updated, error: null })
    deps.state.dataVersion++
    deps.state.cache.clear()
  } catch (e) {
    console.error('[sync]', e)
    await setStatus(deps, { status: 'failed', lastFinishedAt: new Date(), error: e instanceof Error ? e.message : String(e) })
  }
}
