import { createApp } from '../src/app'
import { createSession } from '../src/auth'
import { loadConfig } from '../src/config'
import { openDb, schema } from '../src/db'
import type { BikeSpaceSubmission, Email, Services } from '../src/services'

export const ORIGIN = 'http://localhost:5173'

// Two square "wards" around Bloor St W, standing in for the real boundaries.
const square = (minLng: number, minLat: number, maxLng: number, maxLat: number) => ({
  type: 'MultiPolygon' as const,
  coordinates: [[[[minLng, minLat], [maxLng, minLat], [maxLng, maxLat], [minLng, maxLat], [minLng, minLat]]]],
})
export const WARDS = [
  { id: 11, name: 'University-Rosedale', boundary: square(-79.42, 43.655, -79.38, 43.69) },
  { id: 10, name: 'Spadina-Fort York', boundary: square(-79.42, 43.62, -79.38, 43.655) },
]

export const BLOOR = { lat: 43.6655, lng: -79.4035 }

const submission = (id: number, lat: number, lng: number, issues: string[], when: string): BikeSpaceSubmission => ({
  id,
  latitude: lat,
  longitude: lng,
  issues,
  parking_duration: 'hours',
  parking_time: when,
  comments: `Report ${id}`,
})

/** Stand-ins for Google, email, Turnstile, storage, BikeSpace, the geocoder and Netlify. */
export function fakeServices() {
  const outbox: Email[] = []
  const files = new Map<string, Uint8Array>()
  const submissions = [
    submission(1, 43.6656, -79.4036, ['not_provided'], '2026-11-01T12:00:00Z'),
    submission(2, 43.6657, -79.4034, ['full', 'not_provided'], '2026-11-02T12:00:00Z'),
    submission(3, 43.6654, -79.4033, ['full'], '2026-11-03T12:00:00Z'),
    submission(4, 43.6658, -79.4037, ['damaged'], '2026-11-04T12:00:00Z'),
    submission(5, 43.64, -79.4, ['abandoned'], '2026-11-05T12:00:00Z'),
  ]
  let nextId = 90000
  const calls = { builds: 0 }
  const fakeJwt = (claims: object) =>
    ['{"alg":"none"}', JSON.stringify(claims)].map((p) => Buffer.from(p).toString('base64url')).join('.') + '.sig'

  const services: Services = {
    google: {
      createAuthorizationURL: (state) => new URL(`https://accounts.google.com/o/oauth2/v2/auth?state=${state}`),
      async validateAuthorizationCode(code) {
        if (code === 'bad') throw new Error('rejected')
        // In these tests, the "code" is the email Google would vouch for.
        return { idToken: () => fakeJwt({ email: code, email_verified: true, name: 'Signed In' }) }
      },
    },
    email: { send: async (m) => void outbox.push(m) },
    captcha: { verify: async (token) => token === 'ok' },
    storage: {
      async put(key, bytes) {
        files.set(key, bytes)
        return `http://api.test/media/${key}`
      },
      read: async (key) => files.get(key) ?? null,
      remove: async (key) => void files.delete(key),
    },
    bikespace: {
      // Takes a moment, like the real API, so a second sync request arrives while one is running.
      fetchAll: () => new Promise((resolve) => setTimeout(() => resolve(submissions), 50)),
      async submit(input) {
        const id = nextId++
        submissions.push({ id, ...input })
        return { id }
      },
    },
    geocoder: { search: async (q) => [{ label: `${q}, Toronto, ON`, lat: BLOOR.lat, lng: BLOOR.lng }] },
    netlify: { triggerBuild: async () => void calls.builds++ },
  }
  return { services, outbox, files, submissions, calls }
}

export type Who = 'admin' | 'editor' | 'writer'

export async function setup() {
  const config = loadConfig({ NODE_ENV: 'test', PGLITE_DIR: 'memory://', ALLOWED_ORIGINS: ORIGIN, SITE_URL: 'https://bpat.test' })
  const { db, close } = await openDb(config)
  const fakes = fakeServices()
  const called = new Set<string>()
  const { app, state } = createApp({ db, config, services: fakes.services, validateResponses: true, onCall: (id) => called.add(id) })

  const person = async (email: string, role: Who) => {
    const [user] = await db.insert(schema.users).values({ email, name: email.split('@')[0], role }).returning()
    return { user, token: await createSession(db, user.id) }
  }
  const people = {
    admin: await person('admin@example.com', 'admin'),
    editor: await person('editor@example.com', 'editor'),
    writer: await person('writer@example.com', 'writer'),
  }
  await db.insert(schema.wards).values(WARDS)
  await db.insert(schema.racks).values([
    { id: 'city-1', lat: 43.6655, lng: -79.4034, type: 'ring_and_post', capacity: 2, source: 'city_of_toronto', ward: 11 },
    { id: 'city-2', lat: 43.64, lng: -79.4001, type: 'multi_bike', capacity: 8, source: 'city_of_toronto', ward: 10 },
    { id: 'bpat-1', lat: 43.6659, lng: -79.4031, type: 'bike_corral', capacity: 12, source: 'bpat', ward: 11, installedAt: '2026-06-01' },
  ])

  type Options = { as?: Who | { token: string }; body?: unknown; form?: FormData; headers?: Record<string, string> }
  async function req(method: string, path: string, opts: Options = {}) {
    const headers: Record<string, string> = { ...opts.headers }
    if (opts.as) headers.cookie = `bpat_session=${typeof opts.as === 'string' ? people[opts.as].token : opts.as.token}`
    // Like a browser on bpat.ca: writes carry an Origin header.
    if (method !== 'GET') headers.origin ??= ORIGIN
    let body: FormData | string | undefined
    if (opts.form) {
      body = opts.form
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body)
      headers['content-type'] = 'application/json'
    }
    const res = await app.request(path, { method, headers, body })
    const type = res.headers.get('content-type') ?? ''
    if (type.includes('vector-tile')) return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()), json: undefined as any, text: '' }
    const text = await res.text()
    if (res.status === 500) throw new Error(`${method} ${path} -> 500: ${text}`)
    let json: any
    try {
      json = text && type.includes('json') ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: res.status, headers: res.headers, json, text, bytes: undefined }
  }

  return { app, db, state, config, fakes, called, people, req, close }
}
