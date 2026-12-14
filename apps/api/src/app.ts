import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import type { Config } from './config'
import type { DB } from './db'
import { accountHandlers } from './handlers/accounts'
import { contentHandlers } from './handlers/content'
import { mapHandlers } from './handlers/mapdata'
import { outreachHandlers } from './handlers/outreach'
import { type MountOptions, type State, mountRoutes, newState } from './router'
import type { Services } from './services'
import { specText } from './spec'

export const handlers = { ...contentHandlers, ...outreachHandlers, ...mapHandlers, ...accountHandlers }

export function createApp(opts: { db: DB; config: Config; services: Services; state?: State } & MountOptions) {
  const { db, config, services, state = newState(), ...mount } = opts
  const app = new Hono()

  // The site and the admin app call the API from the browser, with the session cookie.
  app.use(
    '*',
    cors({
      origin: (origin) => (config.allowedOrigins.includes(origin) ? origin : null),
      credentials: true,
      allowHeaders: ['Content-Type', 'If-Match'],
      exposeHeaders: ['ETag', 'Retry-After'],
      maxAge: 600,
    }),
  )
  // Form posts (multipart uploads) from other sites are refused. JSON requests are covered by CORS.
  app.use('*', csrf({ origin: config.allowedOrigins }))

  app.get('/openapi.yaml', (c) => c.body(specText, 200, { 'content-type': 'application/yaml; charset=utf-8' }))
  app.get('/media/*', async (c) => {
    const key = c.req.path.slice('/media/'.length)
    const bytes = await services.storage.read(key)
    if (!bytes) return c.json({ error: { code: 'not_found', message: 'Upload not found.' } }, 404)
    const type = key.endsWith('.pdf') ? 'application/pdf' : 'image/webp'
    return c.body(bytes as unknown as ArrayBuffer, 200, { 'content-type': type, 'Cache-Control': 'public, max-age=31536000, immutable' })
  })

  mountRoutes(app, handlers, { db, config, services, state }, mount)
  // In tests, a response that breaks the spec fails loudly with the reason.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse() // e.g. the CSRF check's 403
    if (mount.validateResponses) return c.text(`SPEC MISMATCH: ${err.message}`, 500)
    console.error(err)
    return c.json({ error: { code: 'internal', message: 'Something went wrong.' } }, 500)
  })

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such endpoint.' } }, 404))
  return { app, state }
}
