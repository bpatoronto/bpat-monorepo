import { randomUUID } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormatsImport from 'ajv-formats'
import { eq } from 'drizzle-orm'
import type { Config } from './config'
import { type DB, schema } from './db'
import { type Role, type User, SESSION_COOKIE, hasRole, userForSession } from './auth'
import { ApiError, type Result, badRequest, forbidden, tooManyRequests, unauthorized } from './lib/http'
import type { Services } from './services'
import { type Route, resolve, routes, spec } from './spec'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** In-process state: rate limits and caches. Fine for one server; a real deployment would use Redis or similar. */
export type State = {
  rateLimits: Map<string, number[]>
  dataVersion: number
  cache: Map<string, unknown>
  /** The BikeSpace sync, while one is running. */
  sync?: Promise<void>
}

export const newState = (): State => ({ rateLimits: new Map(), dataVersion: 0, cache: new Map() })
export type Deps = { db: DB; config: Config; services: Services; state: State }

export type Ctx = Deps & {
  c: Context
  route: Route
  user: User | null
  params: Record<string, any>
  query: Record<string, any>
  headers: Record<string, any>
  body: any
  files: Record<string, File>
  ip: string
  /** The signed-in user, at least this role. Throws 403 otherwise. */
  requireRole(role: Role, message?: string): User
  audit(action: string, targetType: string, targetId: string, summary: string): Promise<void>
  rateLimit(name: string, max: number, windowSeconds: number): void
  rebuild(trigger: 'publish' | 'unpublish' | 'content_change' | 'schedule' | 'manual'): Promise<void>
  /** Call after map data changes, so gap scores and tiles are recalculated. */
  dataChanged(): void
}

export type Handler = (ctx: Ctx) => Promise<Result>

const addFormats = addFormatsImport as unknown as (ajv: Ajv2020) => void

function makeAjv(coerce: boolean) {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateSchema: false,
    ...(coerce ? { coerceTypes: 'array' as const, useDefaults: true } : {}),
  })
  addFormats(ajv)
  ajv.addFormat('binary', true)
  ajv.addSchema(spec, 'spec')
  return ajv
}
const ajvPlain = makeAjv(false)
const ajvCoerce = makeAjv(true)

/** Schemas copied out of the spec still point at '#/components/...'; point them back at the spec. */
function specRefs(node: any): any {
  if (Array.isArray(node)) return node.map(specRefs)
  if (!node || typeof node !== 'object') return node
  const out: any = {}
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === '$ref' && typeof v === 'string' && v.startsWith('#/') ? `spec${v}` : specRefs(v)
  }
  return out
}

const validators = new Map<string, ValidateFunction>()
function validator(key: string, schemaFor: () => any, coerce = false) {
  let v = validators.get(key)
  if (!v) {
    v = (coerce ? ajvCoerce : ajvPlain).compile(specRefs(schemaFor()))
    validators.set(key, v)
  }
  return v
}

function fieldErrors(errors: ErrorObject[] | null | undefined) {
  const fields: Record<string, string> = {}
  for (const e of errors ?? []) {
    const name =
      e.keyword === 'required'
        ? [e.instancePath.slice(1), (e.params as any).missingProperty].filter(Boolean).join('.')
        : e.instancePath.slice(1).replace(/\//g, '.') || 'body'
    fields[name] ??= e.keyword === 'required' ? 'Required' : (e.message ?? 'Invalid')
  }
  return fields
}

function invalid(fields: Record<string, string>) {
  const [first] = Object.keys(fields)
  return badRequest(`${first} ${fields[first] === 'Required' ? 'is required' : fields[first]}`.trim(), fields)
}

export const errorBody = (e: ApiError) => ({
  error: { code: e.code, message: e.message, ...(e.fields ? { fields: e.fields } : {}) },
})

async function buildCtx(c: Context, route: Route, deps: Deps): Promise<Ctx> {
  const { db, state } = deps
  const user = await userForSession(db, getCookie(c, SESSION_COOKIE))

  const security: any[] = route.operation.security ?? spec.security ?? []
  const optional = security.length === 0 || security.some((s) => Object.keys(s).length === 0)
  if (!optional && !user) throw unauthorized()

  // ---- parameters
  const raw = { path: {} as any, query: {} as any, header: {} as any }
  for (const p of route.parameters) {
    if (p.in === 'path') {
      let v = c.req.param(p.name)
      const suffix = route.suffixes[p.name]
      if (suffix && v?.endsWith(suffix)) v = v.slice(0, -suffix.length)
      raw.path[p.name] = v === undefined ? undefined : decodeURIComponent(v)
    } else if (p.in === 'query') {
      const isArray = p.schema?.type === 'array'
      const v = isArray ? c.req.queries(p.name) : c.req.query(p.name)
      if (v !== undefined) raw.query[p.name] = v
    } else if (p.in === 'header') {
      const v = c.req.header(p.name)
      if (v !== undefined) raw.header[p.name] = v
    }
  }
  for (const where of ['path', 'query', 'header'] as const) {
    const params = route.parameters.filter((p) => p.in === where)
    if (!params.length) continue
    const check = validator(
      `${route.operationId}:${where}`,
      () => ({
        type: 'object',
        properties: Object.fromEntries(params.map((p) => [p.name, p.schema ?? {}])),
        required: params.filter((p) => p.required).map((p) => p.name),
      }),
      true,
    )
    if (!check(raw[where])) throw invalid(fieldErrors(check.errors))
  }

  // ---- body
  let body: any
  const files: Record<string, File> = {}
  const requestBody = resolve(route.operation.requestBody)
  if (requestBody) {
    const type = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const declared = Object.keys(requestBody.content ?? {})
    const hasBody = Number(c.req.header('content-length') ?? 1) > 0 && type !== ''
    if (!hasBody) {
      if (requestBody.required) throw badRequest('This request needs a body.')
    } else if (!declared.includes(type)) {
      throw new ApiError(415, 'unsupported_media_type', `Send ${declared.join(' or ')}.`)
    } else if (type === 'application/json') {
      try {
        body = await c.req.json()
      } catch {
        throw badRequest('The body is not valid JSON.')
      }
    } else if (type === 'multipart/form-data') {
      const form = await c.req.parseBody()
      body = {}
      for (const [k, v] of Object.entries(form)) {
        if (v instanceof File) {
          files[k] = v
          body[k] = '(file)'
        } else body[k] = v
      }
    }
    if (body !== undefined) {
      const check = validator(`${route.operationId}:body:${type}`, () => requestBody.content[type].schema)
      if (!check(body)) throw invalid(fieldErrors(check.errors))
    }
  }

  let ip = c.req.header('x-forwarded-for')?.split(',')[0].trim() ?? ''
  if (!ip) {
    try {
      ip = (c.env as any)?.incoming?.socket?.remoteAddress ?? 'unknown'
    } catch {
      ip = 'unknown'
    }
  }

  const ctx: Ctx = {
    ...deps,
    c,
    route,
    user,
    params: raw.path,
    query: raw.query,
    headers: raw.header,
    body,
    files,
    ip,
    requireRole(role, message) {
      if (!user) throw unauthorized()
      if (!hasRole(user, role)) throw forbidden(message ?? `Only ${role}s and up can do this.`)
      return user
    },
    async audit(action, targetType, targetId, summary) {
      if (!user) return
      await db.insert(schema.auditEvents).values({ actorId: user.id, action, targetType, targetId, summary })
    },
    rateLimit(name, max, windowSeconds) {
      const key = `${name}:${ip}`
      const now = Date.now()
      const hits = (state.rateLimits.get(key) ?? []).filter((t) => now - t < windowSeconds * 1000)
      if (hits.length >= max) throw tooManyRequests(Math.ceil((hits[0] + windowSeconds * 1000 - now) / 1000))
      hits.push(now)
      state.rateLimits.set(key, hits)
    },
    async rebuild(trigger) {
      const id = randomUUID().replace(/-/g, '').slice(0, 24)
      await db.insert(schema.builds).values({ id, status: 'queued', trigger })
      try {
        await deps.services.netlify.triggerBuild()
      } catch (e) {
        console.error('[netlify]', e)
        await db.update(schema.builds).set({ status: 'failed', finishedAt: new Date() }).where(eq(schema.builds.id, id))
      }
    },
    dataChanged() {
      state.dataVersion++
      state.cache.clear()
    },
  }
  return ctx
}

function toResponse(c: Context, result: Result) {
  const headers: Record<string, string> = { ...result.headers }
  if (result.status === 204 || (result.body === undefined && result.raw === undefined)) {
    return c.body(null, result.status as any, headers)
  }
  if (result.raw !== undefined) return c.body(result.raw as any, result.status as any, headers)
  headers['content-type'] ??= 'application/json; charset=utf-8'
  return c.body(JSON.stringify(result.body), result.status as any, headers)
}

/** Test mode: every response must be declared in the spec and match its schema. */
export function checkResponse(route: Route, result: Result) {
  const declared = resolve(route.operation.responses?.[String(result.status)])
  if (!declared) throw new Error(`${route.operationId} returned ${result.status}, which the spec doesn't declare`)
  if (result.body === undefined && result.raw === undefined) {
    if (declared.content) throw new Error(`${route.operationId} ${result.status} returned no body, but the spec declares one`)
    return
  }
  const type = (result.headers?.['content-type'] ?? 'application/json').split(';')[0].trim()
  const media = declared.content?.[type]
  if (!media) throw new Error(`${route.operationId} ${result.status} returned ${type}, which the spec doesn't declare`)
  if (result.raw !== undefined) return
  const check = validator(`${route.operationId}:response:${result.status}:${type}`, () => media.schema ?? {})
  if (!check(result.body)) {
    throw new Error(
      `${route.operationId} ${result.status} doesn't match the spec: ${ajvPlain.errorsText(check.errors)}\n` +
        JSON.stringify(result.body, null, 1).slice(0, 1500),
    )
  }
}

export type MountOptions = { validateResponses?: boolean; onCall?: (operationId: string) => void }

export function mountRoutes(app: Hono, handlers: Record<string, Handler>, deps: Deps, options: MountOptions = {}) {
  const all = routes()
  const missing = all.filter((r) => !handlers[r.operationId]).map((r) => r.operationId)
  const extra = Object.keys(handlers).filter((id) => !all.some((r) => r.operationId === id))
  if (missing.length || extra.length) {
    throw new Error(`Handlers don't match the spec. Missing: ${missing.join(', ') || 'none'}. Extra: ${extra.join(', ') || 'none'}.`)
  }

  for (const route of all) {
    app.on(route.method.toUpperCase(), route.honoPath, async (c) => {
      options.onCall?.(route.operationId)
      let result: Result
      try {
        result = await handlers[route.operationId](await buildCtx(c, route, deps))
      } catch (e) {
        if (e instanceof ApiError) {
          result = { status: e.status, body: errorBody(e), headers: e.headers }
        } else {
          console.error(`[${route.operationId}]`, e)
          result = { status: 500, body: { error: { code: 'internal', message: 'Something went wrong.' } } }
        }
      }
      if (options.validateResponses && result.status < 500) checkResponse(route, result)
      return toResponse(c, result)
    })
  }
}
