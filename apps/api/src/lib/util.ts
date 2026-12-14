import { createHash, randomBytes } from 'node:crypto'
import { badRequest } from './http'

export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/** A random, URL-safe secret. Only its hash is ever stored. */
export const randomToken = () => randomBytes(32).toString('base64url')

export function slugify(s: string) {
  return (
    s
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/, '') || 'untitled'
  )
}

/** Turns "410 Bloor St. W., Toronto" and "410 bloor st w toronto" into the same key. */
export function addressKey(address: string) {
  return address
    .toLowerCase()
    .replace(/\btoronto\b|\bontario\b|\bon\b|\bcanada\b/g, ' ')
    .replace(/\b[a-z]\d[a-z]\s?\d[a-z]\d\b/g, ' ') // postal codes
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

// ---- paging. Cursors are opaque to clients; inside they're just an offset.

export function readPage(query: { limit?: number; cursor?: string }) {
  const limit = query.limit ?? 20
  let offset = 0
  if (query.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString())
      if (!Number.isInteger(parsed.o) || parsed.o < 0) throw new Error()
      offset = parsed.o
    } catch {
      throw badRequest('That cursor is not valid.', { cursor: 'Invalid' })
    }
  }
  return { limit, offset }
}

/** Call with up to limit + 1 rows: the extra row tells us there's another page. */
export function pageOf<T>(rows: T[], { limit, offset }: { limit: number; offset: number }) {
  return {
    data: rows.slice(0, limit),
    nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null,
  }
}

// ---- map helpers

export type Bbox = { minLng: number; minLat: number; maxLng: number; maxLat: number }

export function parseBbox(value: string | undefined): Bbox | undefined {
  if (!value) return undefined
  const n = value.split(',').map(Number)
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x)) || n[0] >= n[2] || n[1] >= n[3]) {
    throw badRequest('bbox must be minLng,minLat,maxLng,maxLat.', { bbox: 'Invalid' })
  }
  return { minLng: n[0], minLat: n[1], maxLng: n[2], maxLat: n[3] }
}

export const inBbox = (b: Bbox | undefined, lat: number, lng: number) =>
  !b || (lat >= b.minLat && lat <= b.maxLat && lng >= b.minLng && lng <= b.maxLng)

export function csv(rows: (string | number | boolean | null | undefined)[][]) {
  const cell = (v: string | number | boolean | null | undefined) => {
    const s = v == null ? '' : String(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n'
}

export const readingMinutes = (html: string) =>
  Math.max(1, Math.round(html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length / 200))
