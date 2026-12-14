import { and, desc, eq, gte, isNotNull, lte, notInArray, or, sql } from 'drizzle-orm'
import { cellToBoundary, getResolution, isValidCell, latLngToCell } from 'h3-js'
import booleanPointInPolygon from '@turf/boolean-point-in-polygon'
import { point } from '@turf/helpers'
import type { MultiPolygon, Polygon } from 'geojson'
import { type DB, schema } from '../db'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { ApiError, type Result, badRequest, conflict, created, notFound, ok } from '../lib/http'
import { loadWards, wardFor } from '../lib/geo'
import { RESOLUTION, cellCenter, cellPolygon, gapCell, gapCells, gapProperties, type GapCell } from '../lib/gaps'
import { readSyncStatus, startSync } from '../lib/sync'
import { type Layer, tile } from '../lib/tiles'
import { iso, pageOf, parseBbox, readPage, type Bbox } from '../lib/util'
import type { Deps, Handler } from '../router'
import { pointCollection } from './outreach'

const { reports, racks, rackRequests, properties, wards } = schema
type ReportRow = typeof reports.$inferSelect
type RackRow = typeof racks.$inferSelect

const wantsGeoJson = (accept: string | undefined) => !!accept?.includes('application/geo+json')

const reportOut = (r: ReportRow) => ({
  id: r.id,
  location: { lat: r.lat, lng: r.lng },
  issues: r.issues,
  parkingDuration: r.parkingDuration,
  parkingTime: iso(r.parkingTime),
  comments: r.comments,
  source: 'bikespace',
})

const rackOut = (r: RackRow) => ({
  id: r.id,
  location: { lat: r.lat, lng: r.lng },
  type: r.type,
  capacity: r.capacity,
  source: r.source,
  installedAt: r.installedAt,
})

function within(table: { lat: AnyPgColumn; lng: AnyPgColumn }, b: Bbox | undefined) {
  return b ? [gte(table.lat, b.minLat), lte(table.lat, b.maxLat), gte(table.lng, b.minLng), lte(table.lng, b.maxLng)] : []
}

const syncOut = (s: Awaited<ReturnType<typeof readSyncStatus>>) => ({
  status: s.status,
  lastStartedAt: iso(s.lastStartedAt),
  lastFinishedAt: iso(s.lastFinishedAt),
  reportsAdded: s.reportsAdded,
  reportsUpdated: s.reportsUpdated,
  error: s.error,
})

// ---------------------------------------------------------------- reports

const reportHandlers: Record<string, Handler> = {
  async listReports(ctx) {
    const { db, query } = ctx
    const conds = [...within(reports, parseBbox(query.bbox))]
    if (query.issue?.length) {
      conds.push(or(...(query.issue as string[]).map((i) => sql`${reports.issues} @> ${JSON.stringify([i])}::jsonb`))!)
    }
    if (query.since) conds.push(gte(reports.parkingTime, new Date(query.since)))
    const page = readPage(query)
    const rows = await db
      .select()
      .from(reports)
      .where(and(...conds))
      .orderBy(desc(reports.parkingTime), desc(reports.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    const items = data.map(reportOut)
    if (wantsGeoJson(ctx.c.req.header('accept'))) {
      return ok(pointCollection(items, nextCursor), { 'content-type': 'application/geo+json' })
    }
    return ok({ data: items, nextCursor })
  },

  async createReport(ctx) {
    const { db, body: b } = ctx
    ctx.rateLimit('report', 10, 3600)
    if (!(await ctx.services.captcha.verify(b.captchaToken, ctx.ip))) {
      throw badRequest('The CAPTCHA check failed. Try again.', { captchaToken: 'Invalid' })
    }
    const parkingTime = b.parkingTime ?? new Date().toISOString()
    const { id } = await ctx.services.bikespace.submit({
      latitude: b.location.lat,
      longitude: b.location.lng,
      issues: b.issues,
      parking_duration: b.parkingDuration,
      parking_time: parkingTime,
      comments: b.comments ?? null,
    })
    // Keep a copy now, rather than waiting for the next sync.
    await db
      .insert(reports)
      .values({
        id,
        lat: b.location.lat,
        lng: b.location.lng,
        ward: await wardFor(ctx, b.location.lat, b.location.lng),
        issues: b.issues,
        parkingDuration: b.parkingDuration,
        parkingTime: new Date(parkingTime),
        comments: b.comments ?? '',
      })
      .onConflictDoNothing()
    const [row] = await db.select().from(reports).where(eq(reports.id, id))
    ctx.dataChanged()
    return created(reportOut(row))
  },

  async getReport({ db, params }) {
    const [r] = await db.select().from(reports).where(eq(reports.id, params.reportId))
    if (!r) throw notFound('Report')
    return ok(reportOut(r))
  },

  async getReportSync(ctx) {
    ctx.requireRole('editor')
    return ok(syncOut(await readSyncStatus(ctx)))
  },

  async startReportSync(ctx) {
    ctx.requireRole('admin', 'Only admins can start a sync.')
    if (!(await startSync(ctx))) throw conflict('A sync is already running.', 'sync_running')
    await ctx.audit('reports.sync', 'site', 'bikespace', 'Started a BikeSpace sync')
    return { status: 202, body: syncOut(await readSyncStatus(ctx)) }
  },
}

// ---------------------------------------------------------------- racks

const rackHandlers: Record<string, Handler> = {
  async listRacks(ctx) {
    const { db, query } = ctx
    const conds = [...within(racks, parseBbox(query.bbox))]
    if (query.type) conds.push(eq(racks.type, query.type))
    const page = readPage(query)
    const rows = await db.select().from(racks).where(and(...conds)).orderBy(racks.id).limit(page.limit + 1).offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    const items = data.map(rackOut)
    if (wantsGeoJson(ctx.c.req.header('accept'))) {
      return ok(pointCollection(items, nextCursor), { 'content-type': 'application/geo+json' })
    }
    return ok({ data: items, nextCursor })
  },

  async getRack({ db, params }) {
    const [r] = await db.select().from(racks).where(eq(racks.id, params.rackId))
    if (!r) throw notFound('Rack')
    return ok(rackOut(r))
  },
}

// ---------------------------------------------------------------- gaps

const cellFeature = (c: GapCell) => ({ type: 'Feature', id: c.cellId, geometry: cellPolygon(c.cellId), properties: gapProperties(c) })

/** Bounding box of a hexagon, to narrow database queries before the exact cell check. */
function cellBox(cellId: string): Bbox {
  const ring = cellToBoundary(cellId, true)
  return {
    minLng: Math.min(...ring.map((p) => p[0])),
    maxLng: Math.max(...ring.map((p) => p[0])),
    minLat: Math.min(...ring.map((p) => p[1])),
    maxLat: Math.max(...ring.map((p) => p[1])),
  }
}

const gapHandlers: Record<string, Handler> = {
  async listGaps(ctx) {
    const { query } = ctx
    const bbox = parseBbox(query.bbox)
    const cells = [...(await gapCells(ctx, RESOLUTION[query.cellSize])).values()]
      .filter((c) => c.score >= query.minScore)
      .filter((c) => {
        if (!bbox) return true
        const { lat, lng } = cellCenter(c.cellId)
        return lat >= bbox.minLat && lat <= bbox.maxLat && lng >= bbox.minLng && lng <= bbox.maxLng
      })
      .sort((a, b) => b.score - a.score || b.reports - a.reports)
      .slice(0, query.limit)
    return ok({ type: 'FeatureCollection', features: cells.map(cellFeature) }, { 'content-type': 'application/geo+json' })
  },

  async getGap(ctx) {
    const { db, params } = ctx
    const id = params.cellId
    if (!isValidCell(id) || !Object.values(RESOLUTION).includes(getResolution(id))) throw notFound('Gap')
    const res = getResolution(id)
    const box = cellBox(id)
    const inCell = (r: { lat: number; lng: number }) => latLngToCell(r.lat, r.lng, res) === id
    const [reportRows, requestRows, rackRows] = await Promise.all([
      db.select().from(reports).where(and(...within(reports, box))),
      db
        .select()
        .from(rackRequests)
        .where(and(...within(rackRequests, box), notInArray(rackRequests.status, ['installed', 'declined']))),
      db.select().from(racks).where(and(...within(racks, box))),
    ])
    return ok({
      cell: gapProperties(await gapCell(ctx, id, res)),
      reports: reportRows.filter(inCell).map(reportOut),
      requests: requestRows.filter(inCell).map((r) => ({ id: r.id, status: r.status, location: { lat: r.lat, lng: r.lng } })),
      racks: rackRows.filter(inCell).map(rackOut),
    })
  },
}

// ---------------------------------------------------------------- wards

async function wardStats(deps: Pick<Deps, 'db' | 'state'>) {
  const cached = deps.state.cache.get('wardStats') as Map<number, ReturnType<typeof blankStats>> | undefined
  if (cached) return cached
  const { db } = deps
  const n = sql<number>`count(*)::int`
  const [reportCounts, openCounts, installedCounts, spaces] = await Promise.all([
    db.select({ ward: reports.ward, n }).from(reports).groupBy(reports.ward),
    db
      .select({ ward: rackRequests.ward, n })
      .from(rackRequests)
      .where(notInArray(rackRequests.status, ['installed', 'declined']))
      .groupBy(rackRequests.ward),
    db.select({ ward: rackRequests.ward, n }).from(rackRequests).where(eq(rackRequests.status, 'installed')).groupBy(rackRequests.ward),
    db.select({ ward: racks.ward, n: sql<number>`coalesce(sum(${racks.capacity}), 0)::int` }).from(racks).groupBy(racks.ward),
  ])

  // A ward's gap score is the average of its 10 worst 500 m hexagons.
  const wardRows = await loadWards(deps)
  const cellsBy = new Map<number, GapCell[]>()
  for (const c of (await gapCells(deps, 8)).values()) {
    const { lat, lng } = cellCenter(c.cellId)
    const w = wardRows.find((w) => booleanPointInPolygon(point([lng, lat]), w.boundary as Polygon | MultiPolygon))
    if (w) cellsBy.set(w.id, [...(cellsBy.get(w.id) ?? []), c])
  }

  const stats = new Map<number, ReturnType<typeof blankStats>>()
  const get = (ward: number | null) => {
    if (ward == null) return undefined
    if (!stats.has(ward)) stats.set(ward, blankStats())
    return stats.get(ward)!
  }
  for (const r of reportCounts) if (get(r.ward)) get(r.ward)!.reports = Number(r.n)
  for (const r of openCounts) if (get(r.ward)) get(r.ward)!.openRequests = Number(r.n)
  for (const r of installedCounts) if (get(r.ward)) get(r.ward)!.racksInstalledByBpat = Number(r.n)
  for (const r of spaces) if (get(r.ward)) get(r.ward)!.rackSpaces = Number(r.n)
  for (const [ward, cells] of cellsBy) {
    const worst = cells.sort((a, b) => b.score - a.score)
    get(ward)!.topCells = worst
    const top = worst.slice(0, 10)
    get(ward)!.gapScore = Math.round(top.reduce((sum, c) => sum + c.score, 0) / top.length)
  }
  deps.state.cache.set('wardStats', stats)
  return stats
}

const blankStats = () => ({ reports: 0, openRequests: 0, rackSpaces: 0, racksInstalledByBpat: 0, gapScore: 0, topCells: [] as GapCell[] })

function wardOut(w: typeof wards.$inferSelect, s: ReturnType<typeof blankStats>) {
  const councillor = {
    ...(w.councillorName ? { name: w.councillorName } : {}),
    ...(w.councillorEmail ? { email: w.councillorEmail } : {}),
    ...(w.councillorUrl ? { url: w.councillorUrl } : {}),
  }
  return {
    id: w.id,
    name: w.name,
    ...(Object.keys(councillor).length ? { councillor } : {}),
    reports: s.reports,
    openRequests: s.openRequests,
    rackSpaces: s.rackSpaces,
    racksInstalledByBpat: s.racksInstalledByBpat,
    gapScore: s.gapScore,
  }
}

const wardHandlers: Record<string, Handler> = {
  async listWards(ctx) {
    const stats = await wardStats(ctx)
    const out = (await loadWards(ctx)).map((w) => wardOut(w, stats.get(w.id) ?? blankStats()))
    return ok({ data: out.sort((a, b) => b.gapScore - a.gapScore || a.id - b.id) })
  },

  async getWard(ctx) {
    const w = (await loadWards(ctx)).find((w) => w.id === ctx.params.wardId)
    if (!w) throw notFound('Ward')
    const s = (await wardStats(ctx)).get(w.id) ?? blankStats()
    const installs = await ctx.db
      .select()
      .from(racks)
      .where(and(eq(racks.ward, w.id), isNotNull(racks.installedAt)))
      .orderBy(desc(racks.installedAt))
      .limit(10)
    return ok({
      ...wardOut(w, s),
      boundary: w.boundary,
      topGaps: s.topCells.slice(0, 5).map(gapProperties),
      recentInstalls: installs.map(rackOut),
    })
  },
}

// ---------------------------------------------------------------- tiles and geocoding

const geocodeCache = new Map<string, { at: number; results: { label: string; lat: number; lng: number }[] }>()

async function nearbyProperty(db: DB, lat: number, lng: number) {
  const d = 0.0004 // about 40 m
  const [p] = await db
    .select({ id: properties.id, status: properties.status })
    .from(properties)
    .where(and(gte(properties.lat, lat - d), lte(properties.lat, lat + d), gte(properties.lng, lng - d), lte(properties.lng, lng + d)))
    .limit(1)
  return p ?? null
}

const otherHandlers: Record<string, Handler> = {
  async getTile(ctx): Promise<Result> {
    const { layer, z, x, y } = ctx.params
    if (x >= 2 ** z || y >= 2 ** z || x < 0 || y < 0) throw badRequest('That tile is outside the map.', { x: 'Out of range' })
    const bytes = await tile(ctx, layer as Layer, z, x, y)
    if (!bytes) return { status: 204, headers: { 'Cache-Control': 'public, max-age=3600' } }
    return {
      status: 200,
      raw: bytes,
      headers: { 'content-type': 'application/vnd.mapbox-vector-tile', 'Cache-Control': 'public, max-age=3600' },
    }
  },

  async geocode(ctx) {
    const { query, user, db } = ctx
    ctx.rateLimit('geocode', 60, 60)
    const key = `${query.q.trim().toLowerCase()}|${query.limit}`
    let hit = geocodeCache.get(key)
    if (!hit || Date.now() - hit.at > 24 * 60 * 60 * 1000) {
      hit = { at: Date.now(), results: await ctx.services.geocoder.search(query.q.trim(), query.limit) }
      geocodeCache.set(key, hit)
    }
    const data = []
    for (const r of hit.results) {
      const ward = await wardFor(ctx, r.lat, r.lng)
      data.push({
        label: r.label,
        location: { lat: r.lat, lng: r.lng },
        ...(ward == null ? {} : { ward }),
        // Only the team sees whether BPAT is already talking to this address.
        ...(user ? { property: await nearbyProperty(db, r.lat, r.lng) } : {}),
      })
    }
    return ok({ data })
  },
}

export const mapHandlers: Record<string, Handler> = {
  ...reportHandlers,
  ...rackHandlers,
  ...gapHandlers,
  ...wardHandlers,
  ...otherHandlers,
}

export { ApiError }
