import { cellToBoundary, cellToLatLng, latLngToCell } from 'h3-js'
import { notInArray } from 'drizzle-orm'
import { schema } from '../db'
import type { Deps } from '../router'

/** Hexagon sizes the API offers, as H3 resolutions. */
export const RESOLUTION: Record<number, number> = { 250: 9, 500: 8, 1000: 7 }

export type GapCell = {
  cellId: string
  score: number
  reports: number
  requests: number
  rackSpaces: number
  issues: Record<string, number>
}

/**
 * Demand is BikeSpace reports plus open rack requests (a request counts three times:
 * someone asked BPAT directly). Supply is the capacity of existing racks.
 * The score is high when there's lots of demand and little supply.
 */
export function score(c: Pick<GapCell, 'reports' | 'requests' | 'rackSpaces'>) {
  const demand = c.reports + 3 * c.requests
  return demand === 0 ? 0 : Math.round((100 * demand) / (demand + c.rackSpaces / 2 + 2))
}

export const topIssue = (c: GapCell) => Object.entries(c.issues).sort((a, b) => b[1] - a[1])[0]?.[0]

export function gapProperties(c: GapCell) {
  const issue = topIssue(c)
  return {
    cellId: c.cellId,
    score: c.score,
    reports: c.reports,
    requests: c.requests,
    rackSpaces: c.rackSpaces,
    ...(issue ? { topIssue: issue } : {}),
  }
}

export function cellPolygon(cellId: string) {
  // In GeoJSON mode h3-js already repeats the first point at the end; only close the ring if it didn't.
  const ring = cellToBoundary(cellId, true)
  const [first, last] = [ring[0], ring[ring.length - 1]]
  const closed = first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first]
  return { type: 'Polygon' as const, coordinates: [closed] }
}

export const cellCenter = (cellId: string) => {
  const [lat, lng] = cellToLatLng(cellId)
  return { lat, lng }
}

const blank = (cellId: string): GapCell => ({ cellId, score: 0, reports: 0, requests: 0, rackSpaces: 0, issues: {} })

// BikeSpace has a few reports from far outside Toronto. With no racks nearby they'd
// top every ranking, so gaps only count what's inside the city's bounding box.
const TORONTO = { minLat: 43.581, maxLat: 43.8555, minLng: -79.6393, maxLng: -79.1152 }
const inToronto = (r: { lat: number; lng: number }) =>
  r.lat >= TORONTO.minLat && r.lat <= TORONTO.maxLat && r.lng >= TORONTO.minLng && r.lng <= TORONTO.maxLng

/** Every cell with any demand at this resolution. Cached until map data changes. */
export async function gapCells(deps: Pick<Deps, 'db' | 'state'>, resolution: number): Promise<Map<string, GapCell>> {
  const key = `gaps:${resolution}`
  const cached = deps.state.cache.get(key) as Map<string, GapCell> | undefined
  if (cached) return cached

  const { db } = deps
  const [reportRows, requestRows, rackRows] = await Promise.all([
    db.select({ lat: schema.reports.lat, lng: schema.reports.lng, issues: schema.reports.issues }).from(schema.reports),
    db
      .select({ lat: schema.rackRequests.lat, lng: schema.rackRequests.lng })
      .from(schema.rackRequests)
      .where(notInArray(schema.rackRequests.status, ['installed', 'declined'])),
    db.select({ lat: schema.racks.lat, lng: schema.racks.lng, capacity: schema.racks.capacity }).from(schema.racks),
  ])

  const cells = new Map<string, GapCell>()
  const cell = (lat: number, lng: number) => {
    const id = latLngToCell(lat, lng, resolution)
    let c = cells.get(id)
    if (!c) cells.set(id, (c = blank(id)))
    return c
  }
  for (const r of reportRows.filter(inToronto)) {
    const c = cell(r.lat, r.lng)
    c.reports++
    for (const issue of r.issues as string[]) c.issues[issue] = (c.issues[issue] ?? 0) + 1
  }
  for (const r of requestRows.filter(inToronto)) cell(r.lat, r.lng).requests++
  for (const r of rackRows.filter(inToronto)) cell(r.lat, r.lng).rackSpaces += r.capacity

  for (const [id, c] of cells) {
    if (c.reports + c.requests === 0) cells.delete(id)
    else c.score = score(c)
  }
  deps.state.cache.set(key, cells)
  return cells
}

/** One cell, whether or not it has any demand. */
export async function gapCell(deps: Pick<Deps, 'db' | 'state'>, cellId: string, resolution: number) {
  return (await gapCells(deps, resolution)).get(cellId) ?? blank(cellId)
}
