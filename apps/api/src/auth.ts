import { and, eq, gt, isNull } from 'drizzle-orm'
import type { DB } from './db'
import { schema } from './db'
import { randomToken, sha256 } from './lib/util'

export const SESSION_COOKIE = 'bpat_session'
const SESSION_DAYS = 30
const DAY = 24 * 60 * 60 * 1000

export type Role = 'writer' | 'editor' | 'admin'
export type User = typeof schema.users.$inferSelect

const rank: Record<Role, number> = { writer: 1, editor: 2, admin: 3 }
export const hasRole = (user: User, role: Role) => rank[user.role as Role] >= rank[role]

/** Starts a session and returns the token for the cookie. Only its hash is stored. */
export async function createSession(db: DB, userId: string) {
  const token = randomToken()
  await db.insert(schema.sessions).values({
    tokenHash: sha256(token),
    userId,
    expiresAt: new Date(Date.now() + SESSION_DAYS * DAY),
  })
  return token
}

/** The signed-in user, or null. Sessions that are close to expiring get extended. */
export async function userForSession(db: DB, token: string | undefined): Promise<User | null> {
  if (!token) return null
  const tokenHash = sha256(token)
  const [row] = await db
    .select({ user: schema.users, expiresAt: schema.sessions.expiresAt })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(and(eq(schema.sessions.tokenHash, tokenHash), gt(schema.sessions.expiresAt, new Date()), isNull(schema.users.deletedAt)))
  if (!row) return null
  if (row.expiresAt.getTime() - Date.now() < (SESSION_DAYS / 2) * DAY) {
    await db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() + SESSION_DAYS * DAY) })
      .where(eq(schema.sessions.tokenHash, tokenHash))
  }
  return row.user
}

export const deleteSession = (db: DB, token: string) =>
  db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, sha256(token)))

export const deleteSessionsFor = (db: DB, userId: string) =>
  db.delete(schema.sessions).where(eq(schema.sessions.userId, userId))

export const sessionCookie = (secure: boolean) => ({
  httpOnly: true,
  secure,
  sameSite: 'Lax' as const,
  path: '/',
  maxAge: SESSION_DAYS * 24 * 60 * 60,
})
