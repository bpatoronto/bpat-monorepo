import booleanPointInPolygon from '@turf/boolean-point-in-polygon'
import { point } from '@turf/helpers'
import type { MultiPolygon, Polygon } from 'geojson'
import { schema } from '../db'
import type { Deps } from '../router'

type WardRow = typeof schema.wards.$inferSelect

/** All 25 wards with their boundaries, cached until map data changes. */
export async function loadWards(deps: Pick<Deps, 'db' | 'state'>): Promise<WardRow[]> {
  const cached = deps.state.cache.get('wards') as WardRow[] | undefined
  if (cached) return cached
  const rows = await deps.db.select().from(schema.wards)
  deps.state.cache.set('wards', rows)
  return rows
}

/** Which ward a point is in, or null if it's outside Toronto or wards haven't been imported. */
export async function wardFor(deps: Pick<Deps, 'db' | 'state'>, lat: number, lng: number): Promise<number | null> {
  const pt = point([lng, lat])
  for (const w of await loadWards(deps)) {
    if (booleanPointInPolygon(pt, w.boundary as Polygon | MultiPolygon)) return w.id
  }
  return null
}
