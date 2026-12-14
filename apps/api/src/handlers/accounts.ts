import { and, desc, eq, gte, isNull, ne, sql } from 'drizzle-orm'
import { decodeIdToken, generateCodeVerifier, generateState } from 'arctic'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { SESSION_COOKIE, createSession, deleteSession, deleteSessionsFor, hasRole, sessionCookie } from '../auth'
import { type DB, schema } from '../db'
import { ApiError, badRequest, conflict, created, forbidden, noContent, notFound, ok } from '../lib/http'
import { iso, pageOf, readPage } from '../lib/util'
import type { Ctx, Handler } from '../router'
import * as s from '../serialize'

const { users, auditEvents, builds } = schema

const OAUTH_COOKIES = { state: 'bpat_oauth_state', verifier: 'bpat_oauth_verifier', returnTo: 'bpat_return_to' }

/** Only paths inside the admin app, so a crafted link can't send someone to another site after sign-in. */
const safeReturnTo = (v: string | undefined) => (v && v.startsWith('/') && !v.startsWith('//') && !v.includes('\\') ? v : '/')

const secure = (ctx: Ctx) => ctx.config.env === 'production'

async function loadUser(db: DB, id: string) {
  const [u] = await db.select().from(users).where(and(eq(users.id, id), isNull(users.deletedAt)))
  if (!u) throw notFound('User')
  return u
}

async function adminCount(db: DB) {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.deletedAt)))
  return Number(r.n)
}

const authHandlers: Record<string, Handler> = {
  async startGoogleSignIn(ctx) {
    const google = ctx.services.google
    if (!google) throw new ApiError(503, 'google_off', "Google sign-in isn't set up on this server.")
    const state = generateState()
    const verifier = generateCodeVerifier()
    const url = google.createAuthorizationURL(state, verifier, ['openid', 'email', 'profile'])
    const opts = { httpOnly: true, secure: secure(ctx), sameSite: 'Lax' as const, path: '/v1/auth', maxAge: 600 }
    setCookie(ctx.c, OAUTH_COOKIES.state, state, opts)
    setCookie(ctx.c, OAUTH_COOKIES.verifier, verifier, opts)
    setCookie(ctx.c, OAUTH_COOKIES.returnTo, safeReturnTo(ctx.query.returnTo), opts)
    return { status: 302, headers: { Location: url.toString() } }
  },

  async finishGoogleSignIn(ctx) {
    const { c, db, query, config } = ctx
    const google = ctx.services.google
    if (!google) throw new ApiError(503, 'google_off', "Google sign-in isn't set up on this server.")
    const state = getCookie(c, OAUTH_COOKIES.state)
    const verifier = getCookie(c, OAUTH_COOKIES.verifier)
    const returnTo = safeReturnTo(getCookie(c, OAUTH_COOKIES.returnTo))
    for (const name of Object.values(OAUTH_COOKIES)) deleteCookie(c, name, { path: '/v1/auth' })
    if (!state || !verifier || state !== query.state) throw badRequest('Sign-in expired or was tampered with. Try again.')

    let claims: { email?: string; email_verified?: boolean; name?: string }
    try {
      const tokens = await google.validateAuthorizationCode(query.code, verifier)
      claims = decodeIdToken(tokens.idToken()) as typeof claims
    } catch {
      throw badRequest("Google didn't accept the sign-in. Try again.")
    }
    const email = claims.email?.toLowerCase()
    const [user] = email && claims.email_verified ? await db.select().from(users).where(and(eq(users.email, email), isNull(users.deletedAt))) : []
    if (!user) throw new ApiError(403, 'not_on_team', "That Google account isn't on the team list. Ask an admin to add you.")

    const token = await createSession(db, user.id)
    await db
      .update(users)
      .set({ lastSignInAt: new Date(), ...(user.name ? {} : { name: claims.name ?? '' }) })
      .where(eq(users.id, user.id))
    setCookie(c, SESSION_COOKIE, token, sessionCookie(secure(ctx)))
    return { status: 302, headers: { Location: `${config.adminUrl}${returnTo}` } }
  },

  async signOut(ctx) {
    const token = getCookie(ctx.c, SESSION_COOKIE)
    if (token) await deleteSession(ctx.db, token)
    deleteCookie(ctx.c, SESSION_COOKIE, { path: '/' })
    return noContent()
  },

  async getCurrentUser(ctx) {
    return ok(s.user(ctx.user!))
  },
}

const userHandlers: Record<string, Handler> = {
  async listUsers(ctx) {
    ctx.requireRole('admin', 'Only admins can see who can sign in.')
    const rows = await ctx.db.select().from(users).where(isNull(users.deletedAt)).orderBy(users.email)
    return ok({ data: rows.map(s.user) })
  },

  async createUser(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('admin', 'Only admins can add people.')
    const email = b.email.toLowerCase()
    const [existing] = await db.select().from(users).where(eq(users.email, email))
    if (existing && !existing.deletedAt) throw conflict(`${email} can already sign in.`)
    // Someone removed earlier gets their old account (and posts) back.
    const [u] = existing
      ? await db.update(users).set({ role: b.role, name: b.name ?? existing.name, deletedAt: null }).where(eq(users.id, existing.id)).returning()
      : await db.insert(users).values({ email, name: b.name ?? '', role: b.role }).returning()
    await ctx.audit('user.create', 'user', u.id, `Let ${email} sign in as ${b.role}`)
    return created(s.user(u))
  },

  async updateUser(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('admin', "Only admins can change someone's role.")
    const u = await loadUser(db, ctx.params.userId)
    if (b.role && b.role !== 'admin' && u.role === 'admin' && (await adminCount(db)) <= 1) {
      throw conflict('That would leave the team with no admins.', 'last_admin')
    }
    if (b.name === undefined && b.role === undefined) return ok(s.user(u))
    const [updated] = await db.update(users).set({ name: b.name, role: b.role }).where(eq(users.id, u.id)).returning()
    await ctx.audit('user.update', 'user', u.id, `Updated ${u.email}${b.role && b.role !== u.role ? ` (now ${b.role})` : ''}`)
    return ok(s.user(updated))
  },

  async deleteUser(ctx) {
    const { db } = ctx
    const me = ctx.requireRole('admin', 'Only admins can remove people.')
    const u = await loadUser(db, ctx.params.userId)
    if (u.id === me.id) throw conflict("You can't remove yourself.", 'self')
    if (u.role === 'admin' && (await adminCount(db)) <= 1) throw conflict("You can't remove the last admin.", 'last_admin')
    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, u.id))
    await deleteSessionsFor(db, u.id)
    await ctx.audit('user.delete', 'user', u.id, `Removed ${u.email}`)
    return noContent()
  },

  async deleteUserSessions(ctx) {
    const me = ctx.user!
    const u = await loadUser(ctx.db, ctx.params.userId)
    if (u.id !== me.id && !hasRole(me, 'admin')) throw forbidden('Only admins can sign other people out.')
    await deleteSessionsFor(ctx.db, u.id)
    await ctx.audit('user.sign_out', 'user', u.id, `Signed ${u.email} out everywhere`)
    return noContent()
  },
}

const auditHandlers: Record<string, Handler> = {
  async listAuditEvents(ctx) {
    const { db, query } = ctx
    ctx.requireRole('admin', 'Only admins can read the audit log.')
    const conds = []
    if (query.actor) conds.push(eq(auditEvents.actorId, query.actor))
    if (query.targetType) conds.push(eq(auditEvents.targetType, query.targetType))
    if (query.targetId) conds.push(eq(auditEvents.targetId, query.targetId))
    if (query.since) conds.push(gte(auditEvents.createdAt, new Date(query.since)))
    const page = readPage(query)
    const rows = await db
      .select()
      .from(auditEvents)
      .where(and(...conds))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    const actors = await s.usersById(db, data.map((e) => e.actorId))
    return ok({
      data: data.map((e) => ({
        id: e.id,
        actor: actors.get(e.actorId) ? s.userSummary(actors.get(e.actorId)!) : { id: e.actorId, name: 'Unknown' },
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        summary: e.summary,
        createdAt: iso(e.createdAt),
      })),
      nextCursor,
    })
  },
}

const opsHandlers: Record<string, Handler> = {
  async listSiteBuilds(ctx) {
    ctx.requireRole('editor')
    const rows = await ctx.db.select().from(builds).orderBy(desc(builds.startedAt)).limit(20)
    return ok({
      data: rows.map((b) => ({
        id: b.id,
        status: b.status,
        trigger: b.trigger,
        startedAt: iso(b.startedAt),
        finishedAt: iso(b.finishedAt),
        ...(b.commit ? { commit: b.commit } : {}),
      })),
    })
  },

  async rebuildSite(ctx) {
    ctx.requireRole('editor')
    const [recent] = await ctx.db
      .select()
      .from(builds)
      .where(and(eq(builds.trigger, 'manual'), gte(builds.startedAt, new Date(Date.now() - 60_000)), ne(builds.status, 'failed')))
      .limit(1)
    if (recent) {
      throw new ApiError(429, 'rate_limited', 'A rebuild started less than a minute ago.', undefined, {
        'Retry-After': String(Math.ceil((recent.startedAt.getTime() + 60_000 - Date.now()) / 1000)),
      })
    }
    await ctx.rebuild('manual')
    const [b] = await ctx.db.select().from(builds).orderBy(desc(builds.startedAt)).limit(1)
    await ctx.audit('site.rebuild', 'site', b.id, 'Rebuilt bpat.ca')
    return { status: 202, body: { buildId: b.id, status: 'queued' } }
  },

  async getHealth(ctx) {
    try {
      await ctx.db.execute(sql`select 1`)
    } catch {
      throw new ApiError(503, 'database_down', "The API can't reach its database.")
    }
    return ok({ status: 'ok', version: '0.1.0', time: new Date().toISOString() })
  },
}

export const accountHandlers: Record<string, Handler> = { ...authHandlers, ...userHandlers, ...auditHandlers, ...opsHandlers }
