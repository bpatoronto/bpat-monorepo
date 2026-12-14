import { and, asc, desc, eq, gte, ilike, inArray, lte, notInArray, or, sql } from 'drizzle-orm'
import { type DB, schema } from '../db'
import { badRequest, conflict, created, noContent, notFound, ok } from '../lib/http'
import { findOrCreateProperty, sendQuietly, touchProperty } from '../lib/properties'
import { wardFor } from '../lib/geo'
import { addressKey, csv, iso, pageOf, parseBbox, randomToken, readPage, sha256 } from '../lib/util'
import type { Handler } from '../router'
import * as s from '../serialize'
import { guideRequestsOut } from './content'

const { rackRequests, rackRequestEvents, properties, guideRequests, signups, reports } = schema
type RequestRow = typeof rackRequests.$inferSelect
type PropertyRow = typeof properties.$inferSelect

const CLOSED = ['installed', 'declined']
const like = (q: string) => `%${q.replace(/[%_\\]/g, '\\$&')}%`
const wantsGeoJson = (accept: string | undefined) => !!accept?.includes('application/geo+json')

export function pointCollection(items: { id: string | number; location?: { lat: number; lng: number } }[], nextCursor: string | null) {
  return {
    type: 'FeatureCollection',
    features: items
      .filter((i) => i.location)
      .map((i) => ({
        type: 'Feature',
        id: i.id,
        geometry: { type: 'Point', coordinates: [i.location!.lng, i.location!.lat] },
        properties: i,
      })),
    nextCursor,
  }
}

// ---------------------------------------------------------------- rack requests

async function requestsOut(db: DB, rows: RequestRow[]) {
  if (!rows.length) return []
  const events = await db
    .select()
    .from(rackRequestEvents)
    .where(inArray(rackRequestEvents.requestId, rows.map((r) => r.id)))
    .orderBy(asc(rackRequestEvents.createdAt), asc(rackRequestEvents.id))
  const users = await s.usersById(db, [...rows.map((r) => r.assigneeId), ...events.map((e) => e.authorId)])
  const eventsBy = new Map<string, typeof events>()
  for (const e of events) eventsBy.set(e.requestId, [...(eventsBy.get(e.requestId) ?? []), e])
  return rows.map((r) => {
    const assignee = r.assigneeId ? users.get(r.assigneeId) : undefined
    return {
      id: r.id,
      status: r.status,
      location: { lat: r.lat, lng: r.lng },
      address: r.address,
      ward: r.ward,
      requesterType: r.requesterType,
      name: r.name,
      email: r.email,
      ...(r.spacesWanted == null ? {} : { spacesWanted: r.spacesWanted }),
      details: r.details,
      assignee: assignee ? s.userSummary(assignee) : null,
      history: (eventsBy.get(r.id) ?? []).map((e) => eventOut(e, users)),
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
    }
  })
}

function eventOut(e: typeof rackRequestEvents.$inferSelect, users: Map<string, typeof schema.users.$inferSelect>) {
  const author = e.authorId ? users.get(e.authorId) : undefined
  return {
    id: e.id,
    type: e.type,
    body: e.body,
    ...(e.fromStatus ? { fromStatus: e.fromStatus } : {}),
    ...(e.toStatus ? { toStatus: e.toStatus } : {}),
    author: author ? s.userSummary(author) : { id: e.authorId ?? '00000000-0000-0000-0000-000000000000', name: 'BPAT' },
    createdAt: iso(e.createdAt),
  }
}

async function loadRequest(db: DB, id: string) {
  const [r] = await db.select().from(rackRequests).where(eq(rackRequests.id, id))
  if (!r) throw notFound('Rack request')
  return r
}

// What happens to the property when a request at it moves along.
const propertyStatusFor: Record<string, string | undefined> = {
  owner_contacted: 'in_conversation',
  approved: 'committed',
  installed: 'installed',
}

const rackRequestHandlers: Record<string, Handler> = {
  async createRackRequest(ctx) {
    const { db, body: b, config } = ctx
    ctx.rateLimit('rack-request', 5, 3600)
    if (!(await ctx.services.captcha.verify(b.captchaToken, ctx.ip))) {
      throw badRequest('The CAPTCHA check failed. Try again.', { captchaToken: 'Invalid' })
    }
    const { lat, lng } = b.location
    const ward = await wardFor(ctx, lat, lng)
    const propertyId = b.address ? await findOrCreateProperty(ctx, b.address, { lat, lng }) : null
    const [r] = await db
      .insert(rackRequests)
      .values({
        lat,
        lng,
        ward,
        address: b.address ?? '',
        requesterType: b.requesterType,
        name: b.name ?? '',
        email: b.email.toLowerCase(),
        spacesWanted: b.spacesWanted ?? null,
        details: b.details ?? '',
        propertyId,
      })
      .returning()
    ctx.dataChanged()
    if (config.teamInbox) {
      await sendQuietly(ctx, {
        to: config.teamInbox,
        subject: `New rack request${b.address ? `: ${b.address}` : ''}`,
        text: `${b.name || b.email} (${b.requesterType}) asked for bike parking${b.address ? ` at ${b.address}` : ''}.${b.details ? `\n\n${b.details}` : ''}`,
      })
    }
    return created({ id: r.id, status: r.status })
  },

  async listRackRequests(ctx) {
    const { db, query, user } = ctx
    ctx.requireRole('editor')
    const bbox = parseBbox(query.bbox)
    const conds = []
    if (query.status) conds.push(eq(rackRequests.status, query.status))
    if (query.assignee) conds.push(eq(rackRequests.assigneeId, query.assignee === 'me' ? user!.id : query.assignee))
    if (bbox) {
      conds.push(gte(rackRequests.lat, bbox.minLat), lte(rackRequests.lat, bbox.maxLat), gte(rackRequests.lng, bbox.minLng), lte(rackRequests.lng, bbox.maxLng))
    }
    const page = readPage(query)
    const rows = await db
      .select()
      .from(rackRequests)
      .where(and(...conds))
      .orderBy(desc(rackRequests.createdAt), desc(rackRequests.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    const items = await requestsOut(db, data)
    if (wantsGeoJson(ctx.c.req.header('accept'))) {
      return ok(pointCollection(items, nextCursor), { 'content-type': 'application/geo+json' })
    }
    return ok({ data: items, nextCursor })
  },

  async exportRackRequests(ctx) {
    const { db, query } = ctx
    ctx.requireRole('editor')
    const conds = []
    if (query.status) conds.push(eq(rackRequests.status, query.status))
    if (query.ward) conds.push(eq(rackRequests.ward, query.ward))
    const rows = await db.select().from(rackRequests).where(and(...conds)).orderBy(desc(rackRequests.createdAt))
    const contacts = !!query.includeContacts
    const header = ['id', 'status', 'address', 'ward', 'lat', 'lng', 'requesterType', 'spacesWanted', 'createdAt', ...(contacts ? ['name', 'email'] : [])]
    const body = csv([
      header,
      ...rows.map((r) => [r.id, r.status, r.address, r.ward, r.lat, r.lng, r.requesterType, r.spacesWanted, iso(r.createdAt), ...(contacts ? [r.name, r.email] : [])]),
    ])
    await ctx.audit('rack_request.export', 'rack_request', '*', `Exported ${rows.length} rack requests${contacts ? ' with contact details' : ''}`)
    return {
      status: 200,
      raw: body,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="rack-requests-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    }
  },

  async getRackRequest(ctx) {
    ctx.requireRole('editor')
    return ok((await requestsOut(ctx.db, [await loadRequest(ctx.db, ctx.params.requestId)]))[0])
  },

  async updateRackRequest(ctx) {
    const { db, body: b } = ctx
    const u = ctx.requireRole('editor')
    const r = await loadRequest(db, ctx.params.requestId)
    const patch: Partial<RequestRow> = { updatedAt: new Date() }
    if (b.status && b.status !== r.status) {
      patch.status = b.status
      await db.insert(rackRequestEvents).values({ requestId: r.id, type: 'status_change', fromStatus: r.status, toStatus: b.status, authorId: u.id })
      const propertyStatus = propertyStatusFor[b.status]
      if (r.propertyId && propertyStatus) {
        await db.update(properties).set({ status: propertyStatus, lastActivityAt: new Date() }).where(eq(properties.id, r.propertyId))
      }
    }
    if (b.assigneeId !== undefined && b.assigneeId !== r.assigneeId) {
      if (b.assigneeId) {
        const [assignee] = await db.select().from(schema.users).where(eq(schema.users.id, b.assigneeId))
        if (!assignee || assignee.deletedAt) throw badRequest("assigneeId isn't someone on the team.", { assigneeId: 'Not found' })
        await db.insert(rackRequestEvents).values({ requestId: r.id, type: 'assignment', body: `Assigned to ${assignee.name || assignee.email}`, authorId: u.id })
      } else {
        await db.insert(rackRequestEvents).values({ requestId: r.id, type: 'assignment', body: 'Unassigned', authorId: u.id })
      }
      patch.assigneeId = b.assigneeId
    }
    const [updated] = await db.update(rackRequests).set(patch).where(eq(rackRequests.id, r.id)).returning()
    await touchProperty(ctx, r.propertyId)
    ctx.dataChanged()
    await ctx.audit('rack_request.update', 'rack_request', r.id, `Updated the request${r.address ? ` at ${r.address}` : ''}`)
    return ok((await requestsOut(db, [updated]))[0])
  },

  async deleteRackRequest(ctx) {
    ctx.requireRole('admin', 'Only admins can delete rack requests.')
    const [r] = await ctx.db.delete(rackRequests).where(eq(rackRequests.id, ctx.params.requestId)).returning()
    if (!r) throw notFound('Rack request')
    ctx.dataChanged()
    await ctx.audit('rack_request.delete', 'rack_request', r.id, `Deleted a request from ${r.email}`)
    return noContent()
  },

  async addRackRequestNote(ctx) {
    const u = ctx.requireRole('editor')
    const r = await loadRequest(ctx.db, ctx.params.requestId)
    const [e] = await ctx.db.insert(rackRequestEvents).values({ requestId: r.id, type: 'note', body: ctx.body.body, authorId: u.id }).returning()
    await ctx.db.update(rackRequests).set({ updatedAt: new Date() }).where(eq(rackRequests.id, r.id))
    await touchProperty(ctx, r.propertyId)
    return created(eventOut(e, new Map([[u.id, u]])))
  },
}

// ---------------------------------------------------------------- properties

async function propertiesOut(db: DB, rows: PropertyRow[]) {
  if (!rows.length) return []
  const ids = rows.map((p) => p.id)
  const [rackCounts, guideCounts] = await Promise.all([
    db.select({ id: rackRequests.propertyId, n: sql<number>`count(*)::int` }).from(rackRequests).where(inArray(rackRequests.propertyId, ids)).groupBy(rackRequests.propertyId),
    db.select({ id: guideRequests.propertyId, n: sql<number>`count(*)::int` }).from(guideRequests).where(inArray(guideRequests.propertyId, ids)).groupBy(guideRequests.propertyId),
  ])
  const rc = new Map(rackCounts.map((r) => [r.id, Number(r.n)]))
  const gc = new Map(guideCounts.map((r) => [r.id, Number(r.n)]))
  return rows.map((p) => ({
    id: p.id,
    address: p.address,
    ...(p.lat != null && p.lng != null ? { location: { lat: p.lat, lng: p.lng } } : {}),
    ...(p.ward != null ? { ward: p.ward } : {}),
    type: p.type,
    status: p.status,
    contact: p.contact,
    notes: p.notes,
    rackRequestCount: rc.get(p.id) ?? 0,
    guideRequestCount: gc.get(p.id) ?? 0,
    lastActivityAt: iso(p.lastActivityAt),
    createdAt: iso(p.createdAt),
  }))
}

async function loadProperty(db: DB, id: string) {
  const [p] = await db.select().from(properties).where(eq(properties.id, id))
  if (!p) throw notFound('Property')
  return p
}

const propertyHandlers: Record<string, Handler> = {
  async listProperties(ctx) {
    const { db, query } = ctx
    ctx.requireRole('editor')
    const bbox = parseBbox(query.bbox)
    const conds = []
    if (query.q) conds.push(or(ilike(properties.address, like(query.q)), sql`${properties.contact}->>'name' ilike ${like(query.q)}`)!)
    if (query.status) conds.push(eq(properties.status, query.status))
    if (bbox) conds.push(gte(properties.lat, bbox.minLat), lte(properties.lat, bbox.maxLat), gte(properties.lng, bbox.minLng), lte(properties.lng, bbox.maxLng))
    const page = readPage(query)
    const rows = await db
      .select()
      .from(properties)
      .where(and(...conds))
      .orderBy(desc(properties.lastActivityAt), desc(properties.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    return ok({ data: await propertiesOut(db, data), nextCursor })
  },

  async createProperty(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    if (!b.address?.trim()) throw badRequest('address is required.', { address: 'Required' })
    const key = addressKey(b.address)
    const [taken] = await db.select({ id: properties.id }).from(properties).where(eq(properties.addressKey, key))
    if (taken) throw conflict("There's already a property at that address.")
    const ward = b.location ? await wardFor(ctx, b.location.lat, b.location.lng) : null
    const [p] = await db
      .insert(properties)
      .values({
        address: b.address.trim(),
        addressKey: key,
        lat: b.location?.lat,
        lng: b.location?.lng,
        ward,
        type: b.type ?? 'other',
        status: b.status ?? 'prospect',
        contact: b.contact ?? {},
        notes: b.notes ?? '',
      })
      .returning()
    await ctx.audit('property.create', 'property', p.id, `Added ${p.address}`)
    return created((await propertiesOut(db, [p]))[0])
  },

  async getProperty(ctx) {
    const { db } = ctx
    ctx.requireRole('editor')
    const p = await loadProperty(db, ctx.params.propertyId)
    const [reqs, guideReqs] = await Promise.all([
      db.select().from(rackRequests).where(eq(rackRequests.propertyId, p.id)).orderBy(desc(rackRequests.createdAt)),
      db.select().from(guideRequests).where(eq(guideRequests.propertyId, p.id)).orderBy(desc(guideRequests.createdAt)),
    ])
    return ok({
      ...(await propertiesOut(db, [p]))[0],
      rackRequests: await requestsOut(db, reqs),
      guideRequests: await guideRequestsOut(db, guideReqs),
    })
  },

  async updateProperty(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    const p = await loadProperty(db, ctx.params.propertyId)
    const patch: Partial<PropertyRow> = { lastActivityAt: new Date() }
    if (b.address !== undefined) {
      const key = addressKey(b.address)
      const [taken] = await db.select({ id: properties.id }).from(properties).where(eq(properties.addressKey, key))
      if (taken && taken.id !== p.id) throw badRequest("There's already a property at that address.", { address: 'Taken' })
      patch.address = b.address.trim()
      patch.addressKey = key
    }
    if (b.location !== undefined) {
      patch.lat = b.location.lat
      patch.lng = b.location.lng
      patch.ward = await wardFor(ctx, b.location.lat, b.location.lng)
    }
    for (const k of ['type', 'status', 'contact', 'notes'] as const) if (b[k] !== undefined) patch[k] = b[k]
    const [updated] = await db.update(properties).set(patch).where(eq(properties.id, p.id)).returning()
    await ctx.audit('property.update', 'property', p.id, `Updated ${updated.address}`)
    return ok((await propertiesOut(db, [updated]))[0])
  },
}

// ---------------------------------------------------------------- sign-ups

const signupOut = (r: typeof signups.$inferSelect) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  interests: r.interests,
  ward: r.ward,
  message: r.message,
  confirmedAt: iso(r.confirmedAt),
  createdAt: iso(r.createdAt),
})

const signupHandlers: Record<string, Handler> = {
  async createSignup(ctx) {
    const { db, body: b, config } = ctx
    ctx.rateLimit('signup', 5, 3600)
    if (!(await ctx.services.captcha.verify(b.captchaToken, ctx.ip))) {
      throw badRequest('The CAPTCHA check failed. Try again.', { captchaToken: 'Invalid' })
    }
    const email = b.email.toLowerCase()
    const [existing] = await db.select().from(signups).where(eq(signups.email, email))
    const confirmToken = existing?.confirmedAt ? null : randomToken()
    const unsubscribeToken = randomToken()
    const values = {
      name: b.name ?? existing?.name ?? '',
      interests: [...new Set<string>(b.interests)],
      ward: b.ward ?? existing?.ward ?? null,
      message: b.message ?? existing?.message ?? '',
      unsubscribeTokenHash: sha256(unsubscribeToken),
      updatedAt: new Date(),
      ...(confirmToken ? { confirmTokenHash: sha256(confirmToken) } : {}),
    }
    const [row] = existing
      ? await db.update(signups).set(values).where(eq(signups.id, existing.id)).returning()
      : await db.insert(signups).values({ email, ...values }).returning()
    await sendQuietly(ctx, {
      to: email,
      subject: confirmToken ? 'Confirm your BPAT sign-up' : 'Your BPAT sign-up is updated',
      text: [
        `Thanks for signing up${b.name ? `, ${b.name}` : ''}.`,
        '',
        ...(confirmToken ? ['Confirm your email to finish signing up:', `${config.siteUrl}/get-involved/confirm?token=${confirmToken}`, ''] : []),
        `To stop hearing from us: ${config.siteUrl}/get-involved/unsubscribe?token=${unsubscribeToken}`,
      ].join('\n'),
    })
    return created({ id: row.id })
  },

  async listSignups(ctx) {
    const { db, query } = ctx
    ctx.requireRole('editor')
    const conds = []
    if (query.interest) conds.push(sql`${signups.interests} @> ${JSON.stringify([query.interest])}::jsonb`)
    if (query.ward) conds.push(eq(signups.ward, query.ward))
    const page = readPage(query)
    const rows = await db
      .select()
      .from(signups)
      .where(and(...conds))
      .orderBy(desc(signups.createdAt), desc(signups.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    return ok({ data: data.map(signupOut), nextCursor })
  },

  async confirmSignup({ db, body }) {
    const [row] = await db
      .update(signups)
      .set({ confirmedAt: new Date(), confirmTokenHash: null })
      .where(eq(signups.confirmTokenHash, sha256(body.token)))
      .returning()
    if (!row) throw badRequest('That link has expired or was already used.', { token: 'Invalid' })
    return noContent()
  },

  async unsubscribe({ db, body }) {
    const [row] = await db.select().from(signups).where(eq(signups.unsubscribeTokenHash, sha256(body.token)))
    if (!row) throw badRequest('That link has expired or was already used.', { token: 'Invalid' })
    const remove: string[] | undefined = body.interests
    const interests = remove ? (row.interests as string[]).filter((i) => !remove.includes(i)) : []
    // A new random hash, so the link only works once.
    await db.update(signups).set({ interests, unsubscribeTokenHash: sha256(randomToken()), updatedAt: new Date() }).where(eq(signups.id, row.id))
    return noContent()
  },

  async deleteSignup(ctx) {
    ctx.requireRole('admin', 'Only admins can delete sign-ups.')
    const [row] = await ctx.db.delete(signups).where(eq(signups.id, ctx.params.signupId)).returning()
    if (!row) throw notFound('Sign-up')
    await ctx.audit('signup.delete', 'signup', row.id, "Deleted someone's sign-up details on request")
    return noContent()
  },
}

// ---------------------------------------------------------------- stats

const statsHandlers: Record<string, Handler> = {
  async getStats({ db }) {
    const n = sql<number>`count(*)::int`
    const [[installed], [open], [engaged], [mapped], [wardsDone]] = await Promise.all([
      db
        .select({ n, spaces: sql<number>`coalesce(sum(${rackRequests.spacesWanted}), 0)::int` })
        .from(rackRequests)
        .where(eq(rackRequests.status, 'installed')),
      db.select({ n }).from(rackRequests).where(notInArray(rackRequests.status, CLOSED)),
      db.select({ n }).from(properties).where(inArray(properties.status, ['in_conversation', 'committed'])),
      db.select({ n }).from(reports),
      db
        .select({ n: sql<number>`count(distinct ${rackRequests.ward})::int` })
        .from(rackRequests)
        .where(eq(rackRequests.status, 'installed')),
    ])
    return ok(
      {
        racksInstalled: Number(installed.n),
        rackSpacesAdded: Number(installed.spaces),
        openRequests: Number(open.n),
        propertiesInConversation: Number(engaged.n),
        reportsMapped: Number(mapped.n),
        wardsWithInstalls: Number(wardsDone.n),
        updatedAt: new Date().toISOString(),
      },
      { 'Cache-Control': 'public, max-age=300' },
    )
  },
}

export const outreachHandlers: Record<string, Handler> = {
  ...rackRequestHandlers,
  ...propertyHandlers,
  ...signupHandlers,
  ...statsHandlers,
}
