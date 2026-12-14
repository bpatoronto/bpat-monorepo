// Loads Toronto's 25 ward boundaries from the City's open data, then works out
// which ward every report, rack, request and property is in.
//
//   npm run import:wards                 # downloads from open.toronto.ca
//   npm run import:wards -- wards.geojson
import { readFile } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson'
import { loadConfig } from '../src/config'
import { openDb, schema } from '../src/db'
import { wardFor } from '../src/lib/geo'
import { newState } from '../src/router'

// City Wards (25-ward model), WGS 84. Dataset: https://open.toronto.ca/dataset/city-wards/
const SOURCE =
  'https://ckan0.cf.opendata.inter.prod-toronto.ca/dataset/5e7a8234-f805-43ac-820f-03d7c360b588/resource/737b29e0-8329-4260-b6af-21555ab24f28/download/city-wards-data-4326.geojson'

const from = process.argv[2] ?? SOURCE
const data = (from.startsWith('http') ? await (await fetch(from)).json() : JSON.parse(await readFile(from, 'utf8'))) as FeatureCollection<
  Polygon | MultiPolygon,
  { AREA_SHORT_CODE: string; AREA_NAME: string }
>

const { db, close } = await openDb(loadConfig())
for (const f of data.features) {
  const id = Number(f.properties.AREA_SHORT_CODE)
  const values = { name: f.properties.AREA_NAME, boundary: f.geometry }
  await db.insert(schema.wards).values({ id, ...values }).onConflictDoUpdate({ target: schema.wards.id, set: values })
}
console.log(`Imported ${data.features.length} wards.`)

const deps = { db, state: newState() }
let n = 0
for (const table of [schema.reports, schema.racks, schema.rackRequests, schema.properties] as const) {
  const rows = (await db.select({ id: table.id, lat: table.lat, lng: table.lng }).from(table)) as { id: string | number; lat: number | null; lng: number | null }[]
  for (const r of rows) {
    if (r.lat == null || r.lng == null) continue
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.update(table as any).set({ ward: await wardFor(deps, r.lat, r.lng) }).where(eq((table as any).id, r.id))
    n++
  }
}
console.log(`Updated the ward on ${n} reports, racks, requests and properties.`)
await close()
