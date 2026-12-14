import GeoJSONVT from 'geojson-vt'
import vtpbf from 'vt-pbf'
import type { FeatureCollection } from 'geojson'
import { schema } from '../db'
import type { Deps } from '../router'
import { cellPolygon, gapCells } from './gaps'

export type Layer = 'reports' | 'racks' | 'gaps'

async function featuresFor(deps: Pick<Deps, 'db' | 'state'>, layer: Layer): Promise<FeatureCollection> {
  const { db } = deps
  const point = (lng: number, lat: number) => ({ type: 'Point' as const, coordinates: [lng, lat] })
  if (layer === 'reports') {
    const rows = await db.select().from(schema.reports)
    return {
      type: 'FeatureCollection',
      // Vector tile properties must be plain values, so the issue list becomes a string.
      features: rows.map((r) => ({
        type: 'Feature',
        id: r.id,
        geometry: point(r.lng, r.lat),
        properties: { id: r.id, issues: (r.issues as string[]).join(','), parkingDuration: r.parkingDuration },
      })),
    }
  }
  if (layer === 'racks') {
    const rows = await db.select().from(schema.racks)
    return {
      type: 'FeatureCollection',
      features: rows.map((r) => ({
        type: 'Feature',
        geometry: point(r.lng, r.lat),
        properties: { id: r.id, type: r.type, capacity: r.capacity },
      })),
    }
  }
  const cells = await gapCells(deps, 8)
  return {
    type: 'FeatureCollection',
    features: [...cells.values()].map((c) => ({
      type: 'Feature',
      geometry: cellPolygon(c.cellId),
      properties: { cellId: c.cellId, score: c.score, reports: c.reports, rackSpaces: c.rackSpaces },
    })),
  }
}

/** A Mapbox Vector Tile, or null if the tile is empty. Indexes are cached until map data changes. */
export async function tile(deps: Pick<Deps, 'db' | 'state'>, layer: Layer, z: number, x: number, y: number): Promise<Uint8Array | null> {
  const key = `tiles:${layer}`
  let index = deps.state.cache.get(key) as GeoJSONVT | undefined
  if (!index) {
    index = new GeoJSONVT(await featuresFor(deps, layer), { maxZoom: 18, indexMaxZoom: 6, buffer: 64 })
    deps.state.cache.set(key, index)
  }
  const t = index.getTile(z, x, y)
  if (!t || !t.features.length) return null
  return vtpbf.fromGeojsonVt({ [layer]: t }, { version: 2 })
}
