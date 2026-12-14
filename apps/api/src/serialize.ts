import { inArray } from 'drizzle-orm'
import { type DB, schema } from './db'
import { iso } from './lib/util'

// Turns database rows into the shapes the spec describes. Optional fields are left out
// (undefined) rather than sent as null, unless the spec says they can be null.

type MediaRow = typeof schema.media.$inferSelect
type UserRow = typeof schema.users.$inferSelect

export const media = (m: MediaRow) => ({
  id: m.id,
  url: m.url,
  alt: m.alt,
  width: m.width,
  height: m.height,
  contentType: m.contentType,
  sizeBytes: m.sizeBytes,
  createdAt: iso(m.createdAt),
})

export const userSummary = (u: Pick<UserRow, 'id' | 'name' | 'email'>) => ({ id: u.id, name: u.name || u.email })

export const user = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  createdAt: iso(u.createdAt),
  lastSignInAt: iso(u.lastSignInAt),
})

export const location = (lat: number | null, lng: number | null) =>
  lat == null || lng == null ? undefined : { lat, lng }

/** Looks up several rows by id in one query and returns them keyed by id. */
export async function byId<T extends { id: string }>(
  db: DB,
  table: typeof schema.users | typeof schema.media,
  ids: (string | null | undefined)[],
): Promise<Map<string, T>> {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))]
  if (!wanted.length) return new Map()
  const rows = (await db.select().from(table).where(inArray(table.id, wanted))) as unknown as T[]
  return new Map(rows.map((r) => [r.id, r]))
}

export const usersById = (db: DB, ids: (string | null | undefined)[]) => byId<UserRow>(db, schema.users, ids)
export const mediaById = (db: DB, ids: (string | null | undefined)[]) => byId<MediaRow>(db, schema.media, ids)
