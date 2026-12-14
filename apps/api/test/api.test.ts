import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { eq } from 'drizzle-orm'
import { schema } from '../src/db'
import { createSession } from '../src/auth'
import { publishDuePosts } from '../src/lib/publish'
import { routes } from '../src/spec'
import { latLngToCell } from 'h3-js'
import { BLOOR, ORIGIN, setup } from './helpers'

// One long scenario through the whole API. Every response is checked against openapi.yaml
// as it happens (validateResponses), and the last test checks every operation was called.

let t: Awaited<ReturnType<typeof setup>>
beforeAll(async () => {
  t = await setup()
})
afterAll(async () => {
  await t?.close()
})

const doc = (...content: object[]) => ({ type: 'doc', content })
const para = (...content: object[]) => ({ type: 'paragraph', content })
const text = (s: string, marks?: object[]) => ({ type: 'text', text: s, ...(marks ? { marks } : {}) })
const png = (w = 40, h = 20) => sharp({ create: { width: w, height: h, channels: 3, background: 'red' } }).png().toBuffer()
const upload = (bytes: Uint8Array | Buffer, name: string, type: string, alt = 'A picture') => {
  const form = new FormData()
  form.set('file', new File([new Uint8Array(bytes)], name, { type }))
  form.set('alt', alt)
  return form
}
const tileFor = (z: number, lat: number, lng: number) => {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return { x: Math.floor(((lng + 180) / 360) * n), y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n) }
}

describe('health and auth', () => {
  it('reports healthy', async () => {
    const r = await t.req('GET', '/v1/health')
    expect(r.status).toBe(200)
    expect(r.json.status).toBe('ok')
  })

  it('knows who you are, or that you need to sign in', async () => {
    expect((await t.req('GET', '/v1/auth/me')).status).toBe(401)
    const r = await t.req('GET', '/v1/auth/me', { as: 'writer' })
    expect(r.json).toMatchObject({ email: 'writer@example.com', role: 'writer' })
  })

  it('signs in with Google, only for people on the team list', async () => {
    const start = await t.req('GET', '/v1/auth/google?returnTo=/posts')
    expect(start.status).toBe(302)
    const location = new URL(start.headers.get('location')!)
    expect(location.host).toBe('accounts.google.com')
    const cookies = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const state = location.searchParams.get('state')!

    const wrongState = await t.req('GET', `/v1/auth/google/callback?code=editor@example.com&state=nope`, { headers: { cookie: cookies } })
    expect(wrongState.status).toBe(400)

    const stranger = await t.req('GET', `/v1/auth/google/callback?code=stranger@example.com&state=${state}`, { headers: { cookie: cookies } })
    expect(stranger.status).toBe(403)

    const ok = await t.req('GET', `/v1/auth/google/callback?code=editor@example.com&state=${state}`, { headers: { cookie: cookies } })
    expect(ok.status).toBe(302)
    expect(ok.headers.get('location')).toBe(`${t.config.adminUrl}/posts`)
    const session = ok.headers.getSetCookie().find((c) => c.startsWith('bpat_session='))!
    const token = session.split(';')[0].split('=')[1]
    expect(session).toMatch(/HttpOnly/i)
    expect((await t.req('GET', '/v1/auth/me', { as: { token } })).json.email).toBe('editor@example.com')

    expect((await t.req('POST', '/v1/auth/logout', { as: { token } })).status).toBe(204)
    expect((await t.req('GET', '/v1/auth/me', { as: { token } })).status).toBe(401)
  })

  it("doesn't send people to other sites after sign-in", async () => {
    const start = await t.req('GET', '/v1/auth/google?returnTo=//evil.example')
    const returnTo = start.headers.getSetCookie().find((c) => c.startsWith('bpat_return_to='))!
    expect(decodeURIComponent(returnTo.split(';')[0].split('=')[1])).toBe('/')
  })
})

describe('users and roles', () => {
  let newId = ''
  it('only admins manage users', async () => {
    expect((await t.req('GET', '/v1/users', { as: 'editor' })).status).toBe(403)
    expect((await t.req('GET', '/v1/users', { as: 'admin' })).json.data).toHaveLength(3)
    const r = await t.req('POST', '/v1/users', { as: 'admin', body: { email: 'New@Example.com', role: 'writer' } })
    expect(r.status).toBe(201)
    expect(r.json.email).toBe('new@example.com')
    newId = r.json.id
    expect((await t.req('POST', '/v1/users', { as: 'admin', body: { email: 'new@example.com', role: 'writer' } })).status).toBe(409)
    expect((await t.req('POST', '/v1/users', { as: 'admin', body: { email: 'not-an-email', role: 'writer' } })).status).toBe(400)
  })

  it('changes roles, but never leaves the team without an admin', async () => {
    expect((await t.req('PATCH', `/v1/users/${newId}`, { as: 'admin', body: { role: 'editor' } })).json.role).toBe('editor')
    expect((await t.req('PATCH', `/v1/users/${newId}`, { as: 'admin', body: {} })).json.role).toBe('editor')
    expect((await t.req('PATCH', `/v1/users/${t.people.admin.user.id}`, { as: 'admin', body: { role: 'writer' } })).status).toBe(409)
    expect((await t.req('DELETE', `/v1/users/${t.people.admin.user.id}`, { as: 'admin' })).status).toBe(409)
  })

  it('signs people out everywhere, and removes them', async () => {
    const token = await createSession(t.db, newId)
    expect((await t.req('DELETE', `/v1/users/${t.people.editor.user.id}/sessions`, { as: 'writer' })).status).toBe(403)
    expect((await t.req('DELETE', `/v1/users/${newId}/sessions`, { as: 'admin' })).status).toBe(204)
    expect((await t.req('GET', '/v1/auth/me', { as: { token } })).status).toBe(401)
    expect((await t.req('DELETE', `/v1/users/${newId}`, { as: 'admin' })).status).toBe(204)
    expect((await t.req('GET', '/v1/users', { as: 'admin' })).json.data).toHaveLength(3)
  })
})

const ids: Record<string, string> = {}

describe('content', () => {
  it('manages tags', async () => {
    expect((await t.req('POST', '/v1/tags', { as: 'writer', body: { name: 'Advocacy' } })).status).toBe(403)
    const a = await t.req('POST', '/v1/tags', { as: 'editor', body: { name: 'Advocacy' } })
    expect(a.json).toMatchObject({ slug: 'advocacy', postCount: 0 })
    ids.tag = a.json.id
    await t.req('POST', '/v1/tags', { as: 'editor', body: { name: 'Bloor' } })
    expect((await t.req('POST', '/v1/tags', { as: 'editor', body: { name: 'advocacy' } })).status).toBe(409)
    const temp = await t.req('POST', '/v1/tags', { as: 'editor', body: { name: 'Temp' } })
    expect((await t.req('PATCH', `/v1/tags/${temp.json.id}`, { as: 'editor', body: { name: 'Temporary' } })).json.name).toBe('Temporary')
    expect((await t.req('DELETE', `/v1/tags/${temp.json.id}`, { as: 'editor' })).status).toBe(204)
    expect((await t.req('GET', '/v1/tags')).json.data.map((x: { slug: string }) => x.slug)).toEqual(['advocacy', 'bloor'])
  })

  it('uploads images and PDFs, and refuses anything else', async () => {
    const img = await t.req('POST', '/v1/media', { as: 'writer', form: upload(await png(2400, 1200), 'bikes.png', 'image/png') })
    expect(img.status).toBe(201)
    expect(img.json).toMatchObject({ contentType: 'image/webp', width: 1600, height: 800 })
    ids.image = img.json.id
    const pdf = await t.req('POST', '/v1/media', { as: 'writer', form: upload(Buffer.from('%PDF-1.4\n%fake'), 'guide.pdf', 'application/pdf', 'The plaza guide') })
    expect(pdf.json).toMatchObject({ contentType: 'application/pdf', width: null })
    ids.pdf = pdf.json.id
    expect((await t.req('POST', '/v1/media', { as: 'writer', form: upload(Buffer.from('hello'), 'notes.txt', 'text/plain') })).status).toBe(415)
    expect((await t.req('POST', '/v1/media', { form: upload(await png(), 'x.png', 'image/png') })).status).toBe(401)
    // Form posts from other sites are refused before they reach the API.
    expect((await t.req('POST', '/v1/media', { as: 'writer', form: upload(await png(), 'x.png', 'image/png'), headers: { origin: 'https://evil.example' } })).status).toBe(403)

    const spare = await t.req('POST', '/v1/media', { as: 'writer', form: upload(await png(), 'spare.png', 'image/png') })
    expect((await t.req('PATCH', `/v1/media/${spare.json.id}`, { as: 'writer', body: { alt: 'Six bikes on one post' } })).json.alt).toBe('Six bikes on one post')
    expect((await t.req('GET', '/v1/media', { as: 'writer' })).json.data).toHaveLength(3)
    expect((await t.req('DELETE', `/v1/media/${spare.json.id}`, { as: 'writer' })).status).toBe(403)
    expect((await t.req('DELETE', `/v1/media/${spare.json.id}`, { as: 'editor' })).status).toBe(204)
    expect(t.fakes.files.size).toBe(2)
  })

  it('writes drafts, with safe HTML and unique slugs', async () => {
    const body = doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Why Bloor?')] },
      para(text('Bikes everywhere. ', [{ type: 'bold' }]), text('Bad link', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]), text(' <script>')),
    )
    const r = await t.req('POST', '/v1/posts', {
      as: 'writer',
      body: { title: 'Why Bloor Street needs more bike racks', summary: 'We counted.', body, tags: ['advocacy'], coverImageId: ids.image },
    })
    expect(r.status).toBe(201)
    expect(r.json).toMatchObject({ slug: 'why-bloor-street-needs-more-bike-racks', status: 'draft', tags: ['advocacy'] })
    expect(r.json.bodyHtml).toBe('<h2>Why Bloor?</h2><p><strong>Bikes everywhere. </strong>Bad link &lt;script&gt;</p>')
    expect(r.headers.get('etag')).toBe('"rev-1"')
    ids.post = r.json.id

    const again = await t.req('POST', '/v1/posts', { as: 'writer', body: { title: 'Why Bloor Street needs more bike racks' } })
    expect(again.json.slug).toBe('why-bloor-street-needs-more-bike-racks-2')
    ids.post2 = again.json.id
    expect((await t.req('POST', '/v1/posts', { as: 'writer', body: { title: 'X', slug: 'why-bloor-street-needs-more-bike-racks' } })).status).toBe(409)
    expect((await t.req('POST', '/v1/posts', { as: 'writer', body: { title: 'X', tags: ['nope'] } })).status).toBe(400)
    expect((await t.req('POST', '/v1/posts', { as: 'writer', body: { summary: 'no title' } })).status).toBe(400)
  })

  it('hides drafts from the public', async () => {
    expect((await t.req('GET', `/v1/posts/${ids.post}`)).status).toBe(404)
    expect((await t.req('GET', `/v1/posts/${ids.post}`, { as: 'writer' })).status).toBe(200)
    expect((await t.req('GET', '/v1/posts')).json.data).toHaveLength(0)
    expect((await t.req('GET', '/v1/posts?status=draft')).status).toBe(401)
    expect((await t.req('GET', '/v1/posts?status=draft', { as: 'writer' })).json.data).toHaveLength(2)
    expect((await t.req('GET', `/v1/posts/${crypto.randomUUID()}`, { as: 'writer' })).status).toBe(404)
  })

  it("won't let two people overwrite each other's edits", async () => {
    const path = `/v1/posts/${ids.post}`
    expect((await t.req('PATCH', path, { as: 'writer', body: { title: 'New' } })).status).toBe(400) // no If-Match
    expect((await t.req('PATCH', path, { as: 'writer', body: { title: 'New' }, headers: { 'If-Match': '"rev-9"' } })).status).toBe(412)
    const r = await t.req('PATCH', path, { as: 'writer', body: { summary: 'We counted bikes on Bloor.', tags: ['advocacy', 'bloor'] }, headers: { 'If-Match': '"rev-1"' } })
    expect(r.status).toBe(200)
    expect(r.headers.get('etag')).toBe('"rev-2"')
    expect(r.json.tags).toEqual(['advocacy', 'bloor'])
    expect((await t.req('PATCH', `/v1/posts/${ids.post2}`, { as: 'writer', body: { slug: 'why-bloor-street-needs-more-bike-racks' }, headers: { 'If-Match': '"rev-1"' } })).status).toBe(409)
  })

  it('publishes, and only editors can', async () => {
    const path = `/v1/posts/${ids.post}/publish`
    expect((await t.req('POST', path, { as: 'writer' })).status).toBe(403)
    const before = t.fakes.calls.builds
    const r = await t.req('POST', path, { as: 'editor' })
    expect(r.json.status).toBe('published')
    expect(t.fakes.calls.builds).toBe(before + 1)
    expect((await t.req('POST', path, { as: 'editor' })).status).toBe(409)
    expect((await t.req('GET', `/v1/posts/${ids.post}`)).status).toBe(200)
    expect((await t.req('GET', '/v1/posts?tag=bloor&q=bloor')).json.data).toHaveLength(1)
    expect((await t.req('GET', '/v1/posts?tag=nothing')).json.data).toHaveLength(0)
    // Writers can't change a published post...
    expect((await t.req('PATCH', `/v1/posts/${ids.post}`, { as: 'writer', body: { title: 'x' }, headers: { 'If-Match': '"rev-2"' } })).status).toBe(403)
    // ...but editors can, and a new slug leaves a redirect behind.
    const renamed = await t.req('PATCH', `/v1/posts/${ids.post}`, { as: 'editor', body: { slug: 'bloor-needs-racks' }, headers: { 'If-Match': '"rev-2"' } })
    expect(renamed.json.slug).toBe('bloor-needs-racks')
  })

  it('keeps revisions and restores them', async () => {
    const r = await t.req('GET', `/v1/posts/${ids.post}/revisions?limit=2`, { as: 'writer' })
    expect(r.json.data).toHaveLength(2)
    expect(r.json.nextCursor).toBeTruthy()
    const rest = await t.req('GET', `/v1/posts/${ids.post}/revisions?limit=2&cursor=${r.json.nextCursor}`, { as: 'writer' })
    const oldest = rest.json.data.at(-1)
    expect((await t.req('GET', `/v1/posts/${ids.post}/revisions?cursor=garbage`, { as: 'writer' })).status).toBe(400)
    const restored = await t.req('POST', `/v1/posts/${ids.post}/revisions/${oldest.id}/restore`, { as: 'editor' })
    expect(restored.json.summary).toBe('We counted.')
  })

  it('shares drafts through preview links', async () => {
    const link = await t.req('POST', `/v1/posts/${ids.post2}/preview-links`, { as: 'writer' })
    expect(link.status).toBe(201)
    const token = new URL(link.json.url).searchParams.get('token')!
    expect((await t.req('GET', `/v1/preview/${token}`)).json.id).toBe(ids.post2)
    expect((await t.req('GET', '/v1/preview/not-a-token')).status).toBe(404)
  })

  it('schedules posts, publishes them on time, and unpublishes', async () => {
    const r = await t.req('POST', `/v1/posts/${ids.post2}/publish`, { as: 'editor', body: { publishAt: '2099-01-01T09:00:00Z' } })
    expect(r.json).toMatchObject({ status: 'scheduled', publishedAt: '2099-01-01T09:00:00.000Z' })
    await t.db.update(schema.posts).set({ publishAt: new Date(Date.now() - 1000) }).where(eq(schema.posts.id, ids.post2))
    expect(await publishDuePosts({ db: t.db, config: t.config, services: t.fakes.services, state: t.state })).toBe(1)
    expect((await t.req('GET', '/v1/posts')).json.data).toHaveLength(2)
    expect((await t.req('POST', `/v1/posts/${ids.post2}/unpublish`, { as: 'editor' })).json.status).toBe('draft')
    expect((await t.req('DELETE', `/v1/posts/${ids.post2}`, { as: 'writer' })).status).toBe(403)
    expect((await t.req('DELETE', `/v1/posts/${ids.post2}`, { as: 'editor' })).status).toBe(204)
    expect((await t.req('DELETE', `/v1/media/${ids.image}`, { as: 'editor' })).status).toBe(409) // still the cover
  })

  it('manages the team page', async () => {
    const a = await t.req('POST', '/v1/team-members', { as: 'editor', body: { name: 'Jane Doe', title: 'Outreach lead', headshotId: ids.image } })
    expect(a.json).toMatchObject({ order: 1, headshot: { id: ids.image } })
    const b = await t.req('POST', '/v1/team-members', { as: 'editor', body: { name: 'Sam Lee', title: 'Mapping' } })
    expect(b.json.order).toBe(2)
    expect((await t.req('GET', `/v1/team-members/${a.json.id}`)).json.name).toBe('Jane Doe')
    expect((await t.req('PATCH', `/v1/team-members/${b.json.id}`, { as: 'editor', body: { bio: 'Maps things.' } })).json.bio).toBe('Maps things.')
    expect((await t.req('PATCH', `/v1/team-members/${b.json.id}`, { as: 'editor', body: {} })).json.bio).toBe('Maps things.')
    expect((await t.req('PUT', '/v1/team-members/order', { as: 'editor', body: { ids: [a.json.id] } })).status).toBe(400)
    const order = await t.req('PUT', '/v1/team-members/order', { as: 'editor', body: { ids: [b.json.id, a.json.id] } })
    expect(order.json.data.map((m: { name: string }) => m.name)).toEqual(['Sam Lee', 'Jane Doe'])
    expect((await t.req('DELETE', `/v1/team-members/${b.json.id}`, { as: 'editor' })).status).toBe(204)
    expect((await t.req('GET', '/v1/team-members')).json.data).toHaveLength(1)
    expect((await t.req('POST', '/v1/team-members', { as: 'writer', body: { name: 'X', title: 'Y' } })).status).toBe(403)
  })

  it('manages the FAQ', async () => {
    expect((await t.req('POST', '/v1/faqs', { as: 'editor', body: { question: 'What is BPAT?' } })).status).toBe(400)
    const a = await t.req('POST', '/v1/faqs', { as: 'editor', body: { question: 'What is BPAT?', answer: 'Toronto bike parking advocates.' } })
    const b = await t.req('POST', '/v1/faqs', { as: 'editor', body: { question: 'How can I get involved?', answer: 'Sign up.' } })
    expect((await t.req('PATCH', `/v1/faqs/${b.json.id}`, { as: 'editor', body: { answer: 'Sign up on the site.' } })).json.answer).toBe('Sign up on the site.')
    const order = await t.req('PUT', '/v1/faqs/order', { as: 'editor', body: { ids: [b.json.id, a.json.id] } })
    expect(order.json.data[0].id).toBe(b.json.id)
    expect((await t.req('DELETE', `/v1/faqs/${a.json.id}`, { as: 'editor' })).status).toBe(204)
    expect((await t.req('GET', '/v1/faqs')).json.data).toHaveLength(1)
  })

  it('offers guides and turns requests into leads', async () => {
    const g = await t.req('POST', '/v1/guides', {
      as: 'editor',
      body: { title: 'A rack outside your door', audience: 'Plaza owners', points: ['Fits in half a parking spot'], cta: 'Get the plaza guide', fileId: ids.pdf, published: true },
    })
    expect(g.json).toMatchObject({ slug: 'a-rack-outside-your-door', requestCount: 0 })
    ids.guide = g.json.id
    const draft = await t.req('POST', '/v1/guides', { as: 'editor', body: { title: 'Building guide' } })
    expect((await t.req('GET', '/v1/guides')).json.data).toHaveLength(1)
    expect((await t.req('GET', '/v1/guides')).json.data[0].requestCount).toBeUndefined()
    expect((await t.req('GET', '/v1/guides', { as: 'editor' })).json.data).toHaveLength(2)
    expect((await t.req('GET', `/v1/guides/${draft.json.id}`)).status).toBe(404)
    expect((await t.req('PATCH', `/v1/guides/${draft.json.id}`, { as: 'editor', body: { slug: 'a-rack-outside-your-door' } })).status).toBe(400)
    expect((await t.req('PATCH', `/v1/guides/${draft.json.id}`, { as: 'editor', body: { audience: 'Apartment owners' } })).json.audience).toBe('Apartment owners')
    expect((await t.req('DELETE', `/v1/guides/${draft.json.id}`, { as: 'editor' })).status).toBe(204)

    const ask = { email: 'Owner@Example.com', role: 'owner', address: '410 Bloor St W, Toronto', captchaToken: 'ok' }
    expect((await t.req('POST', `/v1/guides/${ids.guide}/requests`, { body: { ...ask, captchaToken: 'bot' } })).status).toBe(400)
    const r = await t.req('POST', `/v1/guides/${ids.guide}/requests`, { body: ask })
    expect(r.status).toBe(202)
    const mail = t.fakes.outbox.at(-1)!
    expect(mail.to).toBe('Owner@Example.com')
    expect(mail.text).toContain('http://api.test/media/')
    expect((await t.req('GET', `/v1/guides/${ids.guide}`)).status).toBe(200)

    const leads = await t.req('GET', `/v1/guides/${ids.guide}/requests`, { as: 'editor' })
    expect(leads.json.data[0]).toMatchObject({ email: 'owner@example.com', followedUp: false, property: { address: '410 Bloor St W, Toronto' } })
    const done = await t.req('PATCH', `/v1/guides/${ids.guide}/requests/${leads.json.data[0].id}`, { as: 'editor', body: { followedUp: true } })
    expect(done.json.followedUp).toBe(true)
    expect((await t.req('GET', `/v1/guides/${ids.guide}/requests?followedUp=false`, { as: 'editor' })).json.data).toHaveLength(0)
  })

  it('manages redirects, including the one a slug change made', async () => {
    const list = await t.req('GET', '/v1/redirects', { as: 'editor' })
    expect(list.json.data).toContainEqual(expect.objectContaining({ from: '/blogs/why-bloor-street-needs-more-bike-racks', to: '/blogs/bloor-needs-racks', createdBy: null }))
    const r = await t.req('POST', '/v1/redirects', { as: 'editor', body: { from: '/blog', to: '/blogs' } })
    expect(r.status).toBe(201)
    expect((await t.req('POST', '/v1/redirects', { as: 'editor', body: { from: '/blog', to: '/elsewhere' } })).status).toBe(409)
    expect((await t.req('POST', '/v1/redirects', { as: 'editor', body: { from: 'no-slash', to: '/x' } })).status).toBe(400)
    expect((await t.req('DELETE', `/v1/redirects/${r.json.id}`, { as: 'editor' })).status).toBe(204)
  })
})

describe('outreach', () => {
  it('takes rack requests from the public, with spam protection', async () => {
    const ask = { location: BLOOR, address: '410 bloor st. w.', requesterType: 'business', email: 'cafe@example.com', spacesWanted: 6, captchaToken: 'ok' }
    expect((await t.req('POST', '/v1/rack-requests', { body: { ...ask, captchaToken: 'bot' } })).status).toBe(400)
    const r = await t.req('POST', '/v1/rack-requests', { body: ask })
    expect(r.json).toMatchObject({ status: 'new' })
    ids.request = r.json.id
    for (let i = 0; i < 3; i++) {
      expect((await t.req('POST', '/v1/rack-requests', { body: { ...ask, address: `${i + 1} Spam St`, location: { lat: 43.64, lng: -79.4 } } })).status).toBe(201)
    }
    const limited = await t.req('POST', '/v1/rack-requests', { body: ask })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('lets the team work through requests', async () => {
    expect((await t.req('GET', '/v1/rack-requests', { as: 'writer' })).status).toBe(403)
    const list = await t.req('GET', '/v1/rack-requests', { as: 'editor' })
    expect(list.json.data).toHaveLength(4) // the fifth attempt hit the rate limit
    const geo = await t.req('GET', '/v1/rack-requests?status=new&limit=2', { as: 'editor', headers: { accept: 'application/geo+json' } })
    expect(geo.json.type).toBe('FeatureCollection')
    expect(geo.json.features).toHaveLength(2)
    expect(geo.json.nextCursor).toBeTruthy()

    const one = await t.req('GET', `/v1/rack-requests/${ids.request}`, { as: 'editor' })
    expect(one.json).toMatchObject({ ward: 11, email: 'cafe@example.com', assignee: null, history: [] })
    const updated = await t.req('PATCH', `/v1/rack-requests/${ids.request}`, {
      as: 'editor',
      body: { status: 'owner_contacted', assigneeId: t.people.editor.user.id },
    })
    expect(updated.json.history.map((e: { type: string }) => e.type)).toEqual(['status_change', 'assignment'])
    expect((await t.req('GET', '/v1/rack-requests?assignee=me', { as: 'editor' })).json.data).toHaveLength(1)
    const note = await t.req('POST', `/v1/rack-requests/${ids.request}/notes`, { as: 'editor', body: { body: 'Called the manager.' } })
    expect(note.json).toMatchObject({ type: 'note', body: 'Called the manager.' })

    const csv = await t.req('GET', '/v1/rack-requests/export?status=owner_contacted', { as: 'editor' })
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(csv.text.split('\n')[0]).toBe('id,status,address,ward,lat,lng,requesterType,spacesWanted,createdAt')
    expect(csv.text).not.toContain('cafe@example.com')
    expect((await t.req('GET', '/v1/rack-requests/export?includeContacts=true', { as: 'editor' })).text).toContain('cafe@example.com')

    const spam = list.json.data.find((x: { address: string }) => x.address === '1 Spam St')
    expect((await t.req('DELETE', `/v1/rack-requests/${spam.id}`, { as: 'editor' })).status).toBe(403)
    expect((await t.req('DELETE', `/v1/rack-requests/${spam.id}`, { as: 'admin' })).status).toBe(204)
  })

  it('groups everything at an address into one property', async () => {
    const list = await t.req('GET', '/v1/properties?q=bloor', { as: 'editor' })
    expect(list.json.data).toHaveLength(1)
    expect(list.json.data[0]).toMatchObject({ status: 'in_conversation', rackRequestCount: 1, guideRequestCount: 1, ward: 11 })
    const detail = await t.req('GET', `/v1/properties/${list.json.data[0].id}`, { as: 'editor' })
    expect(detail.json.rackRequests).toHaveLength(1)
    expect(detail.json.guideRequests).toHaveLength(1)
    const patched = await t.req('PATCH', `/v1/properties/${list.json.data[0].id}`, {
      as: 'editor',
      body: { contact: { name: 'Pat Manager', role: 'Property manager' }, notes: 'Friendly.' },
    })
    expect(patched.json.contact.name).toBe('Pat Manager')
    expect((await t.req('GET', '/v1/properties?q=pat', { as: 'editor' })).json.data).toHaveLength(1)

    const p = await t.req('POST', '/v1/properties', { as: 'editor', body: { address: '100 Queen St W', type: 'institution', location: { lat: 43.652, lng: -79.384 } } })
    expect(p.json).toMatchObject({ status: 'prospect', ward: 10, rackRequestCount: 0 })
    expect((await t.req('POST', '/v1/properties', { as: 'editor', body: { address: '100 queen st. w' } })).status).toBe(409)
    expect((await t.req('POST', '/v1/properties', { as: 'editor', body: { notes: 'no address' } })).status).toBe(400)
  })

  it('handles sign-ups, confirmation and unsubscribing', async () => {
    const r = await t.req('POST', '/v1/signups', { body: { email: 'Helper@Example.com', interests: ['volunteer', 'newsletter'], ward: 11, captchaToken: 'ok' } })
    expect(r.status).toBe(201)
    const mail = t.fakes.outbox.at(-1)!.text
    const confirm = mail.match(/confirm\?token=([\w-]+)/)![1]
    const unsub = mail.match(/unsubscribe\?token=([\w-]+)/)![1]
    expect((await t.req('POST', '/v1/signups/confirm', { body: { token: confirm } })).status).toBe(204)
    expect((await t.req('POST', '/v1/signups/confirm', { body: { token: confirm } })).status).toBe(400)

    const list = await t.req('GET', '/v1/signups?interest=newsletter', { as: 'editor' })
    expect(list.json.data[0]).toMatchObject({ email: 'helper@example.com', ward: 11 })
    expect(list.json.data[0].confirmedAt).toBeTruthy()
    expect((await t.req('POST', '/v1/signups/unsubscribe', { body: { token: unsub, interests: ['newsletter'] } })).status).toBe(204)
    expect((await t.req('POST', '/v1/signups/unsubscribe', { body: { token: unsub } })).status).toBe(400)
    expect((await t.req('GET', '/v1/signups?interest=newsletter', { as: 'editor' })).json.data).toHaveLength(0)
    expect((await t.req('GET', '/v1/signups?interest=volunteer', { as: 'editor' })).json.data).toHaveLength(1)

    expect((await t.req('DELETE', `/v1/signups/${r.json.id}`, { as: 'editor' })).status).toBe(403)
    expect((await t.req('DELETE', `/v1/signups/${r.json.id}`, { as: 'admin' })).status).toBe(204)
  })
})

describe('map data', () => {
  it('syncs BikeSpace reports, one sync at a time', async () => {
    expect((await t.req('GET', '/v1/reports/sync', { as: 'editor' })).json.status).toBe('idle')
    expect((await t.req('POST', '/v1/reports/sync', { as: 'editor' })).status).toBe(403)
    const started = await t.req('POST', '/v1/reports/sync', { as: 'admin' })
    expect(started.status).toBe(202)
    expect(started.json.status).toBe('running')
    expect((await t.req('POST', '/v1/reports/sync', { as: 'admin' })).status).toBe(409)
    await t.state.sync
    expect((await t.req('GET', '/v1/reports/sync', { as: 'editor' })).json).toMatchObject({ status: 'idle', reportsAdded: 5 })
  })

  it('lists and filters reports', async () => {
    expect((await t.req('GET', '/v1/reports')).json.data).toHaveLength(5)
    expect((await t.req('GET', '/v1/reports?issue=full')).json.data).toHaveLength(2)
    expect((await t.req('GET', '/v1/reports?issue=full&issue=damaged')).json.data).toHaveLength(3)
    expect((await t.req('GET', '/v1/reports?since=2026-11-04T00:00:00Z')).json.data).toHaveLength(2)
    expect((await t.req('GET', '/v1/reports?bbox=-79.41,43.66,-79.40,43.67')).json.data).toHaveLength(4)
    expect((await t.req('GET', '/v1/reports?bbox=1,2,3')).status).toBe(400)
    expect((await t.req('GET', '/v1/reports?issue=imaginary')).status).toBe(400)
    const geo = await t.req('GET', '/v1/reports', { headers: { accept: 'application/geo+json' } })
    expect(geo.json.features[0].geometry.type).toBe('Point')
    expect((await t.req('GET', '/v1/reports/3')).json.comments).toBe('Report 3')
    expect((await t.req('GET', '/v1/reports/999')).status).toBe(404)
  })

  it('passes new reports on to BikeSpace', async () => {
    const report = { location: { lat: 43.6656, lng: -79.4035 }, issues: ['full'], parkingDuration: 'minutes', captchaToken: 'ok' }
    expect((await t.req('POST', '/v1/reports', { body: { ...report, captchaToken: 'bot' } })).status).toBe(400)
    const r = await t.req('POST', '/v1/reports', { body: report })
    expect(r.json).toMatchObject({ id: 90000, issues: ['full'], source: 'bikespace' })
    expect(t.fakes.submissions.at(-1)).toMatchObject({ latitude: 43.6656, parking_duration: 'minutes' })
  })

  it('lists racks', async () => {
    expect((await t.req('GET', '/v1/racks')).json.data).toHaveLength(3)
    expect((await t.req('GET', '/v1/racks?type=bike_corral')).json.data[0].id).toBe('bpat-1')
    expect((await t.req('GET', '/v1/racks', { headers: { accept: 'application/geo+json' } })).json.features).toHaveLength(3)
    expect((await t.req('GET', '/v1/racks/city-1')).json.capacity).toBe(2)
    expect((await t.req('GET', '/v1/racks/nope')).status).toBe(404)
  })

  it('scores gaps on a hexagon grid', async () => {
    const r = await t.req('GET', '/v1/gaps?minScore=0&cellSize=500')
    expect(r.headers.get('content-type')).toContain('application/geo+json')
    const scores = r.json.features.map((f: { properties: { score: number } }) => f.properties.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a)) // worst first
    const bloor = r.json.features.find((f: { id: string }) => f.id === latLngToCell(BLOOR.lat, BLOOR.lng, 8))
    expect(bloor.geometry.type).toBe('Polygon')
    const ring = bloor.geometry.coordinates[0]
    expect(ring).toHaveLength(7) // six corners, then the first again to close it
    expect(ring[0]).toEqual(ring[6])
    // 5 reports + 1 open request (counted 3 times) against 14 rack spaces
    expect(bloor.properties).toMatchObject({ reports: 5, requests: 1, rackSpaces: 14, topIssue: 'full', score: 47 })
    const detail = await t.req('GET', `/v1/gaps/${bloor.properties.cellId}`)
    expect(detail.json.reports).toHaveLength(5)
    expect(detail.json.racks).toHaveLength(2)
    expect(detail.json.requests).toHaveLength(1)
    expect((await t.req('GET', '/v1/gaps?minScore=100')).json.features).toHaveLength(0)
    expect((await t.req('GET', '/v1/gaps/not-a-cell')).status).toBe(404)
  })

  it('compares wards', async () => {
    const list = await t.req('GET', '/v1/wards')
    expect(list.json.data.find((w: { id: number }) => w.id === 11)).toMatchObject({ name: 'University-Rosedale', reports: 5, openRequests: 1, rackSpaces: 14, gapScore: 47 })
    expect(list.json.data[0].gapScore).toBeGreaterThanOrEqual(list.json.data[1].gapScore)
    const ward = await t.req('GET', '/v1/wards/11')
    expect(ward.json.boundary.type).toBe('MultiPolygon')
    expect(ward.json.recentInstalls[0].id).toBe('bpat-1')
    expect(ward.json.topGaps.length).toBeGreaterThan(0)
    expect((await t.req('GET', '/v1/wards/25')).status).toBe(404)
  })

  it('serves vector tiles', async () => {
    const { x, y } = tileFor(14, BLOOR.lat, BLOOR.lng)
    for (const layer of ['reports', 'racks', 'gaps']) {
      const r = await t.req('GET', `/v1/tiles/${layer}/14/${x}/${y}.mvt`)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toBe('application/vnd.mapbox-vector-tile')
      expect(r.bytes!.byteLength).toBeGreaterThan(20)
    }
    expect((await t.req('GET', '/v1/tiles/reports/14/0/0.mvt')).status).toBe(204)
    expect((await t.req('GET', '/v1/tiles/reports/3/0/0.mvt')).status).toBe(400) // below zoom 8
    expect((await t.req('GET', '/v1/tiles/reports/8/999/0.mvt')).status).toBe(400)
  })

  it('looks up addresses, and only tells the team about properties', async () => {
    const pub = await t.req('GET', '/v1/geocode?q=410 Bloor St W')
    expect(pub.json.data[0]).toMatchObject({ ward: 11 })
    expect(pub.json.data[0].property).toBeUndefined()
    const team = await t.req('GET', '/v1/geocode?q=410 Bloor St W', { as: 'editor' })
    expect(team.json.data[0].property).toMatchObject({ status: 'in_conversation' })
    expect((await t.req('GET', '/v1/geocode?q=ab')).status).toBe(400)
  })
})

describe('stats, audit log and the site', () => {
  it('counts impact', async () => {
    await t.req('PATCH', `/v1/rack-requests/${ids.request}`, { as: 'editor', body: { status: 'installed' } })
    expect((await t.req('GET', '/v1/stats')).json).toMatchObject({ racksInstalled: 1, rackSpacesAdded: 6, wardsWithInstalls: 1, reportsMapped: 6 })
  })

  it('keeps an audit log for admins', async () => {
    expect((await t.req('GET', '/v1/audit-log', { as: 'editor' })).status).toBe(403)
    const posts = await t.req('GET', `/v1/audit-log?targetType=post&targetId=${ids.post}`, { as: 'admin' })
    expect(posts.json.data.map((e: { action: string }) => e.action)).toContain('post.publish')
    const mine = await t.req('GET', `/v1/audit-log?actor=${t.people.admin.user.id}&limit=100`, { as: 'admin' })
    expect(mine.json.data.every((e: { actor: { id: string } }) => e.actor.id === t.people.admin.user.id)).toBe(true)
  })

  it('rebuilds the site, at most once a minute', async () => {
    const r = await t.req('POST', '/v1/site/rebuild', { as: 'editor' })
    expect(r.json.status).toBe('queued')
    expect((await t.req('POST', '/v1/site/rebuild', { as: 'editor' })).status).toBe(429)
    const builds = await t.req('GET', '/v1/site/builds', { as: 'editor' })
    expect(builds.json.data[0]).toMatchObject({ id: r.json.buildId, trigger: 'manual' })
    expect(builds.json.data.map((b: { trigger: string }) => b.trigger)).toEqual(expect.arrayContaining(['publish', 'schedule', 'content_change']))
  })

  it('serves the spec and refuses unknown paths', async () => {
    const spec = await t.app.request('/openapi.yaml')
    expect(await spec.text()).toContain('openapi: 3.1.0')
    expect((await t.app.request('/v1/nothing-here')).status).toBe(404)
    expect((await t.app.request('/v1/health', { headers: { origin: ORIGIN } })).headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect((await t.app.request('/v1/health', { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin')).toBeNull()
  })
})

it('called every operation in the spec', () => {
  const missing = routes()
    .map((r) => r.operationId)
    .filter((id) => !t.called.has(id))
  expect(missing).toEqual([])
})
