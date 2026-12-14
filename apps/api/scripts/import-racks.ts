// Loads the City of Toronto's bike parking from open data: street rings and racks,
// high-capacity outdoor parking, and indoor bike stations. Run import:wards first.
//
//   npm run import:racks
import { eq } from 'drizzle-orm'
import type { FeatureCollection, MultiPoint, Point } from 'geojson'
import { loadConfig } from '../src/config'
import { openDb, schema } from '../src/db'
import { wardFor } from '../src/lib/geo'
import { newState } from '../src/router'

const base = 'https://ckan0.cf.opendata.inter.prod-toronto.ca/dataset'
// https://open.toronto.ca/dataset/street-furniture-bicycle-parking/
const STREET = `${base}/71e6c206-96e1-48f1-8f6f-0e804687e3be/resource/b0739c29-33f2-49bd-9dcf-406b71a0edb8/download/street-bicycle-parking-data-4326.geojson`
// https://open.toronto.ca/dataset/bicycle-parking-high-capacity-outdoor/
const HIGH_CAPACITY = `${base}/2c32f356-e0ff-4245-84ba-cc3dd71a5694/resource/9dd8ada5-109d-4ca7-a25a-d0fe234b6710/download/bicycle-parking-map-data-4326.geojson`
// https://open.toronto.ca/dataset/bicycle-parking-bike-stations-indoor/
const INDOOR = `${base}/8e780459-17cc-49c4-a5f0-89dc5bfe8e77/resource/c7829eee-131c-430d-a8de-a0b509b6d8f2/download/bicycle-parking-data-indoor-4326.geojson`

type Props = Record<string, string | null>
const get = async (url: string) => (await (await fetch(url)).json()) as FeatureCollection<Point | MultiPoint, Props>
const coords = (g: Point | MultiPoint) => (g.type === 'Point' ? g.coordinates : g.coordinates[0])
const num = (v: string | null | undefined) => (v == null || v === 'None' || v === '' ? null : Number(v))
const year = (v: string | null | undefined) => (num(v) ? `${num(v)}-01-01` : null) // the City only records the year

const { db, close } = await openDb(loadConfig())
const deps = { db, state: newState() }
const rows: (typeof schema.racks.$inferInsert)[] = []

// Street furniture: mostly post-and-ring stands that hold two bikes.
const streetTypes: Record<string, [string, number]> = {
  Ring: ['ring_and_post', 2],
  Rack: ['multi_bike', 5],
  Shelter: ['other', 10],
  'Art Stand': ['other', 2],
}
for (const f of (await get(STREET)).features) {
  const p = f.properties
  if (p.STATUS !== 'Existing') continue
  const [lng, lat] = coords(f.geometry)
  const [type, capacity] = streetTypes[p.ASSETTYPE ?? ''] ?? ['other', 2]
  rows.push({ id: `city-${p.ID}`, lat, lng, type, capacity, source: 'city_of_toronto', ward: num(p.WARD), installedAt: null })
}

const highTypes: Record<string, string> = { 'Bike Rack': 'multi_bike', 'Angled Bike Rack': 'multi_bike', 'Bike Corral': 'bike_corral', 'Bike Shelter': 'other' }
for (const f of (await get(HIGH_CAPACITY)).features) {
  const p = f.properties
  const [lng, lat] = coords(f.geometry)
  rows.push({
    id: `city-hc-${p.ID}`,
    lat,
    lng,
    type: highTypes[p.PARKING_TYPE ?? ''] ?? 'other',
    capacity: num(p.BICYCLE_CAPACITY) ?? 8,
    source: 'city_of_toronto',
    ward: await wardFor(deps, lat, lng),
    installedAt: year(p.YEAR_INSTALLED),
  })
}

for (const f of (await get(INDOOR)).features) {
  const p = f.properties
  const [lng, lat] = coords(f.geometry)
  rows.push({
    id: `city-indoor-${p.ID}`,
    lat,
    lng,
    type: 'bike_station',
    capacity: num(p.BIKE_CAPACITY) ?? 50,
    source: 'city_of_toronto',
    ward: await wardFor(deps, lat, lng),
    installedAt: year(p.YR_INSTALL),
  })
}

// Replace the City's racks wholesale; BPAT's own installs are left alone.
await db.delete(schema.racks).where(eq(schema.racks.source, 'city_of_toronto'))
const seen = new Set<string>()
const unique = rows.filter((r) => !seen.has(r.id) && seen.add(r.id))
for (let i = 0; i < unique.length; i += 1000) await db.insert(schema.racks).values(unique.slice(i, i + 1000))
console.log(`Imported ${unique.length} racks with ${unique.reduce((n, r) => n + r.capacity, 0)} spaces.`)
await close()
