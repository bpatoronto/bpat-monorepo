import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'
import { Google } from 'arctic'
import type { Config } from './config'
import { ApiError } from './lib/http'

// Everything the API talks to outside its own database. Each one has a
// development fallback, so the API runs locally without any accounts.

export type GoogleAuth = {
  createAuthorizationURL(state: string, codeVerifier: string, scopes: string[]): URL
  validateAuthorizationCode(code: string, codeVerifier: string): Promise<{ idToken(): string }>
}

export type Email = { to: string; subject: string; text: string }

export type BikeSpaceSubmission = {
  id: number
  latitude: number
  longitude: number
  issues: string[]
  parking_duration: string
  parking_time: string
  comments: string | null
}

export type BikeSpaceInput = Omit<BikeSpaceSubmission, 'id'>

export type Services = {
  google: GoogleAuth | null
  email: { send(message: Email): Promise<void> }
  captcha: { verify(token: string, ip?: string): Promise<boolean> }
  storage: {
    put(key: string, bytes: Uint8Array, contentType: string): Promise<string>
    read(key: string): Promise<Uint8Array | null>
    remove(key: string): Promise<void>
  }
  bikespace: { fetchAll(): Promise<BikeSpaceSubmission[]>; submit(input: BikeSpaceInput): Promise<{ id: number }> }
  geocoder: { search(q: string, limit: number): Promise<{ label: string; lat: number; lng: number }[]> }
  netlify: { triggerBuild(): Promise<void> }
}

const userAgent = 'bpat-api/0.1 (+https://bpat.ca)'

export function defaultServices(config: Config): Services {
  return {
    google: config.google ? new Google(config.google.clientId, config.google.clientSecret, config.google.redirectUri) : null,

    email: {
      async send(message) {
        if (!config.resendApiKey) {
          console.info(`[email] RESEND_API_KEY isn't set, so not sending "${message.subject}"`)
          return
        }
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: config.emailFrom, ...message }),
        })
        if (!res.ok) throw new Error(`Resend said ${res.status}: ${await res.text()}`)
      },
    },

    captcha: {
      async verify(token, ip) {
        // Without a Turnstile secret (local development), only the token "dev" passes.
        if (!config.turnstileSecret) return token === 'dev'
        const form = new URLSearchParams({ secret: config.turnstileSecret, response: token })
        if (ip) form.set('remoteip', ip)
        const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form })
        return res.ok && ((await res.json()) as { success?: boolean }).success === true
      },
    },

    storage: localStorage(config),

    bikespace: {
      async fetchAll() {
        const all: BikeSpaceSubmission[] = []
        for (let page = 1; page <= 20; page++) {
          const res = await fetch(`${config.bikespaceApi}/submissions?limit=5000${page > 1 ? `&offset=${page}` : ''}`, {
            headers: { 'User-Agent': userAgent },
          })
          if (!res.ok) throw new Error(`BikeSpace said ${res.status}`)
          const data = (await res.json()) as { submissions: BikeSpaceSubmission[]; pagination: { has_next: boolean } }
          all.push(...data.submissions)
          if (!data.pagination.has_next) break
        }
        return all
      },
      async submit(input) {
        if (!config.bikespaceSubmit) {
          throw new ApiError(502, 'bikespace_off', 'Sending reports to BikeSpace is turned off on this server.')
        }
        const res = await fetch(`${config.bikespaceApi}/submissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
          body: JSON.stringify(input),
        })
        if (!res.ok) throw new ApiError(502, 'bikespace_error', `BikeSpace didn't accept the report (${res.status}).`)
        const data = (await res.json()) as { submission_id: number }
        return { id: data.submission_id }
      },
    },

    geocoder: {
      async search(q, limit) {
        // Toronto's bounding box, so "King St" doesn't match one in another city.
        const url = new URL(config.geocoderUrl)
        url.search = new URLSearchParams({
          q,
          format: 'jsonv2',
          limit: String(limit),
          countrycodes: 'ca',
          viewbox: '-79.6393,43.8555,-79.1152,43.5810',
          bounded: '1',
        }).toString()
        const res = await fetch(url, { headers: { 'User-Agent': userAgent } })
        if (!res.ok) throw new ApiError(502, 'geocoder_error', 'The address lookup service is unavailable.')
        const rows = (await res.json()) as { display_name: string; lat: string; lon: string }[]
        return rows.map((r) => ({ label: r.display_name, lat: Number(r.lat), lng: Number(r.lon) }))
      },
    },

    netlify: {
      async triggerBuild() {
        if (!config.netlifyBuildHook) {
          console.info('[netlify] NETLIFY_BUILD_HOOK isn\'t set, so not rebuilding bpat.ca')
          return
        }
        const res = await fetch(config.netlifyBuildHook, { method: 'POST' })
        if (!res.ok) throw new Error(`Netlify said ${res.status}`)
      },
    },
  }
}

/** Files on local disk, served by the API at /media/<key>. */
function localStorage(config: Config): Services['storage'] {
  const root = config.uploadsDir
  const pathFor = (key: string) => {
    const p = normalize(join(root, key))
    if (!p.startsWith(normalize(root))) throw new Error('Bad media key')
    return p
  }
  return {
    async put(key, bytes) {
      const p = pathFor(key)
      await mkdir(dirname(p), { recursive: true })
      await writeFile(p, bytes)
      return `${config.publicApiUrl}/media/${key}`
    },
    async read(key) {
      try {
        return new Uint8Array(await readFile(pathFor(key)))
      } catch {
        return null
      }
    },
    async remove(key) {
      await rm(pathFor(key), { force: true })
    },
  }
}
