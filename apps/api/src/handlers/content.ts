import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, ilike, inArray, ne, or, sql } from 'drizzle-orm'
import sharp from 'sharp'
import { hasRole } from '../auth'
import { type DB, schema } from '../db'
import { ApiError, accepted, badRequest, conflict, created, forbidden, noContent, notFound, ok, unauthorized } from '../lib/http'
import { findOrCreateProperty, sendQuietly } from '../lib/properties'
import { emptyDoc, tiptapToHtml } from '../lib/tiptap'
import { iso, pageOf, randomToken, readPage, readingMinutes, sha256, slugify } from '../lib/util'
import type { Ctx, Handler } from '../router'
import * as s from '../serialize'

const { posts, postTags, postRevisions, previewLinks, tags, media, teamMembers, faqs, guides, guideRequests, redirects } = schema
type PostRow = typeof posts.$inferSelect

const like = (q: string) => `%${q.replace(/[%_\\]/g, '\\$&')}%`

// ---------------------------------------------------------------- posts

async function postSummaries(db: DB, rows: PostRow[]) {
  if (!rows.length) return []
  const [authors, covers, tagRows] = await Promise.all([
    s.usersById(db, rows.map((r) => r.authorId)),
    s.mediaById(db, rows.map((r) => r.coverImageId)),
    db
      .select({ postId: postTags.postId, slug: tags.slug })
      .from(postTags)
      .innerJoin(tags, eq(tags.id, postTags.tagId))
      .where(inArray(postTags.postId, rows.map((r) => r.id))),
  ])
  const tagsBy = new Map<string, string[]>()
  for (const t of tagRows) tagsBy.set(t.postId, [...(tagsBy.get(t.postId) ?? []), t.slug])
  return rows.map((p) => {
    const author = authors.get(p.authorId)
    const cover = p.coverImageId ? covers.get(p.coverImageId) : undefined
    return {
      id: p.id,
      slug: p.slug,
      title: p.title,
      summary: p.summary,
      status: p.status,
      // For a scheduled post, when it will go live.
      publishedAt: iso(p.status === 'scheduled' ? p.publishAt : p.publishedAt),
      author: author ? s.userSummary(author) : { id: p.authorId, name: 'Unknown' },
      tags: (tagsBy.get(p.id) ?? []).sort(),
      coverImage: cover ? s.media(cover) : null,
      readingMinutes: readingMinutes(p.bodyHtml),
    }
  })
}

async function fullPost(db: DB, p: PostRow) {
  const [summary] = await postSummaries(db, [p])
  return {
    ...summary,
    body: p.body,
    bodyHtml: p.bodyHtml,
    seo: {
      ...(p.seoTitle ? { title: p.seoTitle } : {}),
      ...(p.seoDescription ? { description: p.seoDescription } : {}),
    },
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
  }
}

const etag = (p: PostRow) => `"rev-${p.revision}"`

async function loadPost(db: DB, id: string) {
  const [p] = await db.select().from(posts).where(eq(posts.id, id))
  if (!p) throw notFound('Post')
  return p
}

/** Writers can edit their own drafts. Editors can edit anything. */
function requireEditable(ctx: Ctx, p: PostRow) {
  const u = ctx.requireRole('writer')
  if (hasRole(u, 'editor')) return u
  if (p.authorId !== u.id || p.status !== 'draft') throw forbidden('Writers can only edit their own drafts.')
  return u
}

async function slugTaken(db: DB, slug: string, exceptId?: string) {
  const [r] = await db
    .select({ id: posts.id })
    .from(posts)
    .where(and(eq(posts.slug, slug), exceptId ? ne(posts.id, exceptId) : undefined))
  return !!r
}

async function tagIdsFor(db: DB, slugs: string[] | undefined) {
  if (!slugs) return undefined
  const wanted = [...new Set(slugs)]
  if (!wanted.length) return []
  const rows = await db.select().from(tags).where(inArray(tags.slug, wanted))
  const missing = wanted.filter((w) => !rows.some((r) => r.slug === w))
  if (missing.length) throw badRequest(`There's no tag called "${missing[0]}". Create it first.`, { tags: 'Unknown tag' })
  return rows.map((r) => r.id)
}

async function checkMedia(db: DB, id: string | null | undefined, field: string) {
  if (!id) return
  const [m] = await db.select({ id: media.id }).from(media).where(eq(media.id, id))
  if (!m) throw badRequest(`${field} doesn't match an upload.`, { [field]: 'Not found' })
}

/** Keeps old links working after a slug change, and keeps chains short. */
async function addRedirect(db: DB, from: string, to: string) {
  await db.update(redirects).set({ to }).where(eq(redirects.to, from))
  await db
    .insert(redirects)
    .values({ from, to })
    .onConflictDoUpdate({ target: redirects.from, set: { to } })
}

async function saveRevision(db: DB, p: PostRow, authorId: string) {
  await db.insert(postRevisions).values({ postId: p.id, title: p.title, summary: p.summary, body: p.body, authorId })
}

const postHandlers: Record<string, Handler> = {
  async listPosts({ db, query, user }) {
    const status = query.status ?? 'published'
    if (status !== 'published' && !user) throw unauthorized()
    const conds = [eq(posts.status, status)]
    if (query.author) conds.push(eq(posts.authorId, query.author))
    if (query.slug) conds.push(eq(posts.slug, query.slug))
    if (query.q) conds.push(or(ilike(posts.title, like(query.q)), ilike(posts.summary, like(query.q)))!)
    if (query.tag) {
      conds.push(
        inArray(
          posts.id,
          db.select({ id: postTags.postId }).from(postTags).innerJoin(tags, eq(tags.id, postTags.tagId)).where(eq(tags.slug, query.tag)),
        ),
      )
    }
    const page = readPage(query)
    const rows = await db
      .select()
      .from(posts)
      .where(and(...conds))
      .orderBy(status === 'published' ? desc(posts.publishedAt) : desc(posts.updatedAt), desc(posts.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    return ok({ data: await postSummaries(db, data), nextCursor })
  },

  async createPost(ctx) {
    const { db, body: b } = ctx
    const u = ctx.requireRole('writer')
    let slug = b.slug as string | undefined
    if (slug) {
      if (await slugTaken(db, slug)) throw conflict('A post with that slug already exists.')
    } else {
      const base = slugify(b.title)
      slug = base
      for (let n = 2; await slugTaken(db, slug); n++) slug = `${base}-${n}`
    }
    const tagIds = await tagIdsFor(db, b.tags)
    await checkMedia(db, b.coverImageId, 'coverImageId')
    const doc = b.body ?? emptyDoc()
    const [p] = await db
      .insert(posts)
      .values({
        slug,
        title: b.title,
        summary: b.summary ?? '',
        body: doc,
        bodyHtml: tiptapToHtml(doc),
        seoTitle: b.seo?.title,
        seoDescription: b.seo?.description,
        authorId: u.id,
        coverImageId: b.coverImageId ?? null,
      })
      .returning()
    if (tagIds?.length) await db.insert(postTags).values(tagIds.map((tagId) => ({ postId: p.id, tagId })))
    await saveRevision(db, p, u.id)
    await ctx.audit('post.create', 'post', p.id, `Created "${p.title}"`)
    return { status: 201, body: await fullPost(db, p), headers: { ETag: etag(p) } }
  },

  async getPost({ db, params, user }) {
    const p = await loadPost(db, params.postId)
    // Drafts are invisible to the public, not forbidden: don't reveal they exist.
    if (p.status !== 'published' && !user) throw notFound('Post')
    return ok(await fullPost(db, p), { ETag: etag(p) })
  },

  async updatePost(ctx) {
    const { db, body: b } = ctx
    const p = await loadPost(db, ctx.params.postId)
    const u = requireEditable(ctx, p)
    const stale = () => new ApiError(412, 'edit_conflict', 'This post changed since you opened it. Reload, then try again.')
    if (ctx.headers['If-Match'] !== etag(p)) throw stale()

    const patch: Partial<PostRow> = { updatedAt: new Date(), revision: p.revision + 1 }
    if (b.title !== undefined) patch.title = b.title
    if (b.summary !== undefined) patch.summary = b.summary
    if (b.body !== undefined) {
      patch.body = b.body
      patch.bodyHtml = tiptapToHtml(b.body)
    }
    if (b.seo !== undefined) {
      patch.seoTitle = b.seo?.title ?? null
      patch.seoDescription = b.seo?.description ?? null
    }
    if (b.coverImageId !== undefined) {
      await checkMedia(db, b.coverImageId, 'coverImageId')
      patch.coverImageId = b.coverImageId
    }
    if (b.slug !== undefined && b.slug !== p.slug) {
      if (await slugTaken(db, b.slug, p.id)) throw conflict('A post with that slug already exists.')
      patch.slug = b.slug
    }
    const tagIds = await tagIdsFor(db, b.tags)

    // Only update if nobody saved in between, even since the check above.
    const [updated] = await db
      .update(posts)
      .set(patch)
      .where(and(eq(posts.id, p.id), eq(posts.revision, p.revision)))
      .returning()
    if (!updated) throw stale()
    if (patch.slug && p.status === 'published') await addRedirect(db, `/blogs/${p.slug}`, `/blogs/${patch.slug}`)
    if (tagIds) {
      await db.delete(postTags).where(eq(postTags.postId, p.id))
      if (tagIds.length) await db.insert(postTags).values(tagIds.map((tagId) => ({ postId: p.id, tagId })))
    }
    await saveRevision(db, updated, u.id)
    if (updated.status === 'published') await ctx.rebuild('content_change')
    await ctx.audit('post.update', 'post', p.id, `Edited "${updated.title}"`)
    return ok(await fullPost(db, updated), { ETag: etag(updated) })
  },

  async deletePost(ctx) {
    ctx.requireRole('editor', 'Only editors can delete posts.')
    const p = await loadPost(ctx.db, ctx.params.postId)
    await ctx.db.delete(posts).where(eq(posts.id, p.id))
    if (p.status === 'published') await ctx.rebuild('unpublish')
    await ctx.audit('post.delete', 'post', p.id, `Deleted "${p.title}"`)
    return noContent()
  },

  async publishPost(ctx) {
    const { db } = ctx
    ctx.requireRole('editor', 'Only editors can publish posts.')
    const p = await loadPost(db, ctx.params.postId)
    const at = ctx.body?.publishAt ? new Date(ctx.body.publishAt) : null
    let updated: PostRow
    if (at && at.getTime() > Date.now()) {
      ;[updated] = await db.update(posts).set({ status: 'scheduled', publishAt: at, publishedAt: null }).where(eq(posts.id, p.id)).returning()
      await ctx.audit('post.schedule', 'post', p.id, `Scheduled "${p.title}" for ${at.toISOString()}`)
    } else {
      if (p.status === 'published') throw conflict('This post is already published.')
      ;[updated] = await db.update(posts).set({ status: 'published', publishedAt: new Date(), publishAt: null }).where(eq(posts.id, p.id)).returning()
      await ctx.rebuild('publish')
      await ctx.audit('post.publish', 'post', p.id, `Published "${p.title}"`)
    }
    return ok(await fullPost(db, updated))
  },

  async unpublishPost(ctx) {
    const { db } = ctx
    ctx.requireRole('editor', 'Only editors can unpublish posts.')
    const p = await loadPost(db, ctx.params.postId)
    const [updated] = await db.update(posts).set({ status: 'draft', publishedAt: null, publishAt: null }).where(eq(posts.id, p.id)).returning()
    if (p.status === 'published') await ctx.rebuild('unpublish')
    await ctx.audit('post.unpublish', 'post', p.id, `Unpublished "${p.title}"`)
    return ok(await fullPost(db, updated))
  },

  async listPostRevisions({ db, params, query }) {
    await loadPost(db, params.postId)
    const page = readPage(query)
    const rows = await db
      .select()
      .from(postRevisions)
      .where(eq(postRevisions.postId, params.postId))
      .orderBy(desc(postRevisions.createdAt), desc(postRevisions.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    const authors = await s.usersById(db, data.map((r) => r.authorId))
    return ok({
      data: data.map((r) => ({
        id: r.id,
        title: r.title,
        author: authors.get(r.authorId) ? s.userSummary(authors.get(r.authorId)!) : { id: r.authorId, name: 'Unknown' },
        createdAt: iso(r.createdAt),
      })),
      nextCursor,
    })
  },

  async restorePostRevision(ctx) {
    const { db, params } = ctx
    const p = await loadPost(db, params.postId)
    const u = requireEditable(ctx, p)
    const [rev] = await db
      .select()
      .from(postRevisions)
      .where(and(eq(postRevisions.id, params.revisionId), eq(postRevisions.postId, p.id)))
    if (!rev) throw notFound('Revision')
    const [updated] = await db
      .update(posts)
      .set({
        title: rev.title,
        summary: rev.summary,
        body: rev.body,
        bodyHtml: tiptapToHtml(rev.body),
        revision: p.revision + 1,
        updatedAt: new Date(),
      })
      .where(eq(posts.id, p.id))
      .returning()
    await saveRevision(db, updated, u.id)
    if (updated.status === 'published') await ctx.rebuild('content_change')
    await ctx.audit('post.restore', 'post', p.id, `Restored an older version of "${updated.title}"`)
    return ok(await fullPost(db, updated))
  },

  async createPostPreviewLink({ db, params, config }) {
    const p = await loadPost(db, params.postId)
    const token = randomToken()
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    await db.insert(previewLinks).values({ tokenHash: sha256(token), postId: p.id, expiresAt })
    return created({ url: `${config.siteUrl}/blogs/preview?token=${token}`, expiresAt: iso(expiresAt) })
  },

  async getPostPreview({ db, params }) {
    const [row] = await db
      .select({ post: posts })
      .from(previewLinks)
      .innerJoin(posts, eq(posts.id, previewLinks.postId))
      .where(and(eq(previewLinks.tokenHash, sha256(params.token)), gt(previewLinks.expiresAt, new Date())))
    if (!row) throw new ApiError(404, 'not_found', 'That preview link is wrong or has expired.')
    return ok(await fullPost(db, row.post))
  },
}

// ---------------------------------------------------------------- tags

async function tagCounts(db: DB) {
  const rows = await db
    .select({ tagId: postTags.tagId, n: sql<number>`count(*)::int` })
    .from(postTags)
    .innerJoin(posts, eq(posts.id, postTags.postId))
    .where(eq(posts.status, 'published'))
    .groupBy(postTags.tagId)
  return new Map(rows.map((r) => [r.tagId, Number(r.n)]))
}

const tagOut = (t: typeof tags.$inferSelect, counts: Map<string, number>) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  postCount: counts.get(t.id) ?? 0,
})

async function loadTag(db: DB, id: string) {
  const [t] = await db.select().from(tags).where(eq(tags.id, id))
  if (!t) throw notFound('Tag')
  return t
}

const tagHandlers: Record<string, Handler> = {
  async listTags({ db }) {
    const [rows, counts] = await Promise.all([db.select().from(tags).orderBy(asc(tags.name)), tagCounts(db)])
    return ok({ data: rows.map((t) => tagOut(t, counts)) })
  },

  async createTag(ctx) {
    ctx.requireRole('editor')
    const slug = ctx.body.slug ?? slugify(ctx.body.name)
    const [taken] = await ctx.db.select({ id: tags.id }).from(tags).where(eq(tags.slug, slug))
    if (taken) throw conflict('A tag with that slug already exists.')
    const [t] = await ctx.db.insert(tags).values({ slug, name: ctx.body.name }).returning()
    await ctx.audit('tag.create', 'tag', t.id, `Created tag "${t.name}"`)
    return created(tagOut(t, new Map()))
  },

  async updateTag(ctx) {
    ctx.requireRole('editor')
    const t = await loadTag(ctx.db, ctx.params.tagId)
    const slug = ctx.body.slug ?? t.slug
    if (slug !== t.slug) {
      const [taken] = await ctx.db.select({ id: tags.id }).from(tags).where(eq(tags.slug, slug))
      if (taken) throw conflict('A tag with that slug already exists.')
    }
    const [updated] = await ctx.db.update(tags).set({ name: ctx.body.name, slug }).where(eq(tags.id, t.id)).returning()
    await ctx.audit('tag.update', 'tag', t.id, `Renamed tag "${t.name}" to "${updated.name}"`)
    return ok(tagOut(updated, await tagCounts(ctx.db)))
  },

  async deleteTag(ctx) {
    ctx.requireRole('editor')
    const t = await loadTag(ctx.db, ctx.params.tagId)
    await ctx.db.delete(tags).where(eq(tags.id, t.id))
    await ctx.audit('tag.delete', 'tag', t.id, `Deleted tag "${t.name}"`)
    return noContent()
  },
}

// ---------------------------------------------------------------- media

const MAX_UPLOAD = 10 * 1024 * 1024
const unsupported = () => new ApiError(415, 'unsupported_media_type', "That isn't a JPEG, PNG, WebP or AVIF image, or a PDF.")

async function loadMedia(db: DB, id: string) {
  const [m] = await db.select().from(media).where(eq(media.id, id))
  if (!m) throw notFound('Upload')
  return m
}

const mediaHandlers: Record<string, Handler> = {
  async listMedia({ db, query }) {
    const page = readPage(query)
    const rows = await db.select().from(media).orderBy(desc(media.createdAt), desc(media.id)).limit(page.limit + 1).offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    return ok({ data: data.map(s.media), nextCursor })
  },

  async uploadMedia(ctx) {
    const u = ctx.requireRole('writer')
    const file = ctx.files.file
    if (!file) throw badRequest('file is required.', { file: 'Required' })
    if (file.size > MAX_UPLOAD) throw new ApiError(413, 'too_large', 'The file is over 10 MB.')
    const input = new Uint8Array(await file.arrayBuffer())

    let bytes: Uint8Array
    let contentType: string
    let width: number | null = null
    let height: number | null = null
    if (Buffer.from(input.subarray(0, 5)).toString('latin1') === '%PDF-') {
      bytes = input
      contentType = 'application/pdf'
    } else {
      const meta = await sharp(input).metadata().catch(() => null)
      // AVIF reports itself as heif.
      if (!meta?.format || !['jpeg', 'png', 'webp', 'heif'].includes(meta.format)) throw unsupported()
      const out = await sharp(input)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true })
        .catch(() => {
          throw unsupported()
        })
      bytes = new Uint8Array(out.data)
      contentType = 'image/webp'
      width = out.info.width
      height = out.info.height
    }

    const now = new Date()
    const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.${contentType === 'application/pdf' ? 'pdf' : 'webp'}`
    const url = await ctx.services.storage.put(key, bytes, contentType)
    const [m] = await ctx.db
      .insert(media)
      .values({ key, url, alt: ctx.body.alt, width, height, contentType, sizeBytes: bytes.byteLength, createdById: u.id })
      .returning()
    await ctx.audit('media.upload', 'media', m.id, `Uploaded ${file.name || 'a file'}`)
    return created(s.media(m))
  },

  async updateMedia(ctx) {
    const m = await loadMedia(ctx.db, ctx.params.mediaId)
    const [updated] = await ctx.db.update(media).set({ alt: ctx.body.alt }).where(eq(media.id, m.id)).returning()
    await ctx.audit('media.update', 'media', m.id, 'Changed alt text')
    return ok(s.media(updated))
  },

  async deleteMedia(ctx) {
    const { db } = ctx
    ctx.requireRole('editor')
    const m = await loadMedia(db, ctx.params.mediaId)
    const [usedByPost] = await db.select({ id: posts.id }).from(posts).where(eq(posts.coverImageId, m.id)).limit(1)
    const [usedByMember] = await db.select({ id: teamMembers.id }).from(teamMembers).where(eq(teamMembers.headshotId, m.id)).limit(1)
    const [usedByGuide] = await db.select({ id: guides.id }).from(guides).where(eq(guides.fileId, m.id)).limit(1)
    if (usedByPost || usedByMember || usedByGuide) {
      throw conflict(`This upload is still used by a ${usedByPost ? 'post' : usedByMember ? 'team member' : 'guide'}.`, 'in_use')
    }
    await ctx.services.storage.remove(m.key)
    await db.delete(media).where(eq(media.id, m.id))
    await ctx.audit('media.delete', 'media', m.id, 'Deleted an upload')
    return noContent()
  },
}

// ---------------------------------------------------------------- ordered lists (team page, FAQ)

type Ordered = typeof teamMembers | typeof faqs

async function nextOrder(db: DB, table: Ordered) {
  const [r] = await db.select({ n: sql<number>`coalesce(max(${table.order}), 0)::int` }).from(table)
  return Number(r.n) + 1
}

async function reorder(db: DB, table: Ordered, ids: string[], what: string) {
  const rows: { id: string }[] = await db.select({ id: table.id }).from(table)
  const all = new Set(rows.map((r) => r.id))
  if (ids.length !== all.size || new Set(ids).size !== ids.length || ids.some((id) => !all.has(id))) {
    throw badRequest(`Send every ${what}'s id exactly once.`, { ids: `Must list every ${what}` })
  }
  for (const [i, id] of ids.entries()) {
    await db.update(table).set({ order: i + 1 }).where(eq(table.id, id))
  }
}

// ---------------------------------------------------------------- team

type MemberRow = typeof teamMembers.$inferSelect

async function membersOut(db: DB, rows: MemberRow[]) {
  const heads = await s.mediaById(db, rows.map((r) => r.headshotId))
  return rows.map((r) => {
    const head = r.headshotId ? heads.get(r.headshotId) : undefined
    return { id: r.id, name: r.name, title: r.title, bio: r.bio, headshot: head ? s.media(head) : null, links: r.links, order: r.order }
  })
}

async function loadMember(db: DB, id: string) {
  const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, id))
  if (!m) throw notFound('Team member')
  return m
}

const allMembers = (db: DB) => db.select().from(teamMembers).orderBy(asc(teamMembers.order))

const teamHandlers: Record<string, Handler> = {
  async listTeamMembers({ db }) {
    return ok({ data: await membersOut(db, await allMembers(db)) })
  },

  async createTeamMember(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    await checkMedia(db, b.headshotId, 'headshotId')
    const [m] = await db
      .insert(teamMembers)
      .values({ name: b.name, title: b.title, bio: b.bio ?? '', headshotId: b.headshotId ?? null, links: b.links ?? {}, order: await nextOrder(db, teamMembers) })
      .returning()
    await ctx.rebuild('content_change')
    await ctx.audit('team.create', 'team_member', m.id, `Added ${m.name} to the team page`)
    return created((await membersOut(db, [m]))[0])
  },

  async reorderTeamMembers(ctx) {
    ctx.requireRole('editor')
    await reorder(ctx.db, teamMembers, ctx.body.ids, 'team member')
    await ctx.rebuild('content_change')
    await ctx.audit('team.reorder', 'team_member', '*', 'Reordered the team page')
    return ok({ data: await membersOut(ctx.db, await allMembers(ctx.db)) })
  },

  async getTeamMember({ db, params }) {
    return ok((await membersOut(db, [await loadMember(db, params.memberId)]))[0])
  },

  async updateTeamMember(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    const m = await loadMember(db, ctx.params.memberId)
    if (b.headshotId !== undefined) await checkMedia(db, b.headshotId, 'headshotId')
    const patch = { name: b.name, title: b.title, bio: b.bio, headshotId: b.headshotId, links: b.links }
    if (Object.values(patch).every((v) => v === undefined)) return ok((await membersOut(db, [m]))[0])
    const [updated] = await db.update(teamMembers).set(patch).where(eq(teamMembers.id, m.id)).returning()
    await ctx.rebuild('content_change')
    await ctx.audit('team.update', 'team_member', m.id, `Edited ${updated.name}`)
    return ok((await membersOut(db, [updated]))[0])
  },

  async deleteTeamMember(ctx) {
    ctx.requireRole('editor')
    const m = await loadMember(ctx.db, ctx.params.memberId)
    await ctx.db.delete(teamMembers).where(eq(teamMembers.id, m.id))
    await ctx.rebuild('content_change')
    await ctx.audit('team.delete', 'team_member', m.id, `Removed ${m.name} from the team page`)
    return noContent()
  },
}

// ---------------------------------------------------------------- FAQ

const faqOut = (f: typeof faqs.$inferSelect) => ({ id: f.id, question: f.question, answer: f.answer, order: f.order, updatedAt: iso(f.updatedAt) })
const allFaqs = (db: DB) => db.select().from(faqs).orderBy(asc(faqs.order))

const faqHandlers: Record<string, Handler> = {
  async listFaqs({ db }) {
    return ok({ data: (await allFaqs(db)).map(faqOut) })
  },

  async createFaq(ctx) {
    ctx.requireRole('editor')
    const { question, answer } = ctx.body
    if (!question?.trim() || !answer?.trim()) {
      throw badRequest('question and answer are both required.', { ...(question?.trim() ? {} : { question: 'Required' }), ...(answer?.trim() ? {} : { answer: 'Required' }) })
    }
    const [f] = await ctx.db.insert(faqs).values({ question, answer, order: await nextOrder(ctx.db, faqs) }).returning()
    await ctx.rebuild('content_change')
    await ctx.audit('faq.create', 'faq', f.id, `Added "${f.question}"`)
    return created(faqOut(f))
  },

  async reorderFaqs(ctx) {
    ctx.requireRole('editor')
    await reorder(ctx.db, faqs, ctx.body.ids, 'FAQ entry')
    await ctx.rebuild('content_change')
    await ctx.audit('faq.reorder', 'faq', '*', 'Reordered the FAQ')
    return ok({ data: (await allFaqs(ctx.db)).map(faqOut) })
  },

  async updateFaq(ctx) {
    ctx.requireRole('editor')
    const [f] = await ctx.db.select().from(faqs).where(eq(faqs.id, ctx.params.faqId))
    if (!f) throw notFound('FAQ entry')
    const [updated] = await ctx.db
      .update(faqs)
      .set({ question: ctx.body.question, answer: ctx.body.answer, updatedAt: new Date() })
      .where(eq(faqs.id, f.id))
      .returning()
    await ctx.rebuild('content_change')
    await ctx.audit('faq.update', 'faq', f.id, `Edited "${updated.question}"`)
    return ok(faqOut(updated))
  },

  async deleteFaq(ctx) {
    ctx.requireRole('editor')
    const [f] = await ctx.db.delete(faqs).where(eq(faqs.id, ctx.params.faqId)).returning()
    if (!f) throw notFound('FAQ entry')
    await ctx.rebuild('content_change')
    await ctx.audit('faq.delete', 'faq', f.id, `Deleted "${f.question}"`)
    return noContent()
  },
}

// ---------------------------------------------------------------- guides

type GuideRow = typeof guides.$inferSelect

const guideOut = (g: GuideRow, requestCount?: number) => ({
  id: g.id,
  slug: g.slug,
  audience: g.audience,
  title: g.title,
  points: g.points,
  cta: g.cta,
  ...(requestCount === undefined ? {} : { requestCount }),
  updatedAt: iso(g.updatedAt),
})

async function requestCounts(db: DB) {
  const rows = await db.select({ guideId: guideRequests.guideId, n: sql<number>`count(*)::int` }).from(guideRequests).groupBy(guideRequests.guideId)
  return new Map(rows.map((r) => [r.guideId, Number(r.n)]))
}

async function loadGuide(db: DB, id: string, allowUnpublished: boolean) {
  const [g] = await db.select().from(guides).where(eq(guides.id, id))
  if (!g || (!g.published && !allowUnpublished)) throw notFound('Guide')
  return g
}

async function guideSlugTaken(db: DB, slug: string, exceptId?: string) {
  const [r] = await db.select({ id: guides.id }).from(guides).where(and(eq(guides.slug, slug), exceptId ? ne(guides.id, exceptId) : undefined))
  return !!r
}

export async function guideRequestsOut(db: DB, rows: (typeof guideRequests.$inferSelect)[]) {
  const ids = [...new Set(rows.map((r) => r.propertyId).filter((x): x is string => !!x))]
  const props = ids.length ? await db.select().from(schema.properties).where(inArray(schema.properties.id, ids)) : []
  const byId = new Map(props.map((p) => [p.id, p]))
  return rows.map((r) => {
    const prop = r.propertyId ? byId.get(r.propertyId) : undefined
    return {
      id: r.id,
      guide: { ...(r.guideId ? { id: r.guideId } : {}), title: r.guideTitle },
      name: r.name,
      email: r.email,
      role: r.role,
      address: r.address,
      message: r.message,
      property: prop ? { id: prop.id, address: prop.address } : null,
      followedUp: r.followedUp,
      createdAt: iso(r.createdAt),
    }
  })
}

const guideHandlers: Record<string, Handler> = {
  async listGuides({ db, user }) {
    const rows = await db
      .select()
      .from(guides)
      .where(user ? undefined : eq(guides.published, true))
      .orderBy(asc(guides.title))
    const counts = user ? await requestCounts(db) : undefined
    return ok({ data: rows.map((g) => guideOut(g, counts ? (counts.get(g.id) ?? 0) : undefined)) })
  },

  async createGuide(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    if (!b.title?.trim()) throw badRequest('title is required.', { title: 'Required' })
    const slug = b.slug ?? slugify(b.title)
    if (await guideSlugTaken(db, slug)) throw conflict('A guide with that slug already exists.')
    await checkMedia(db, b.fileId, 'fileId')
    const [g] = await db
      .insert(guides)
      .values({ slug, title: b.title, audience: b.audience ?? '', points: b.points ?? [], cta: b.cta ?? '', fileId: b.fileId ?? null, published: b.published ?? false })
      .returning()
    if (g.published) await ctx.rebuild('content_change')
    await ctx.audit('guide.create', 'guide', g.id, `Created guide "${g.title}"`)
    return created(guideOut(g, 0))
  },

  async getGuide({ db, params, user }) {
    const g = await loadGuide(db, params.guideId, !!user)
    return ok(guideOut(g, user ? ((await requestCounts(db)).get(g.id) ?? 0) : undefined))
  },

  async updateGuide(ctx) {
    const { db, body: b } = ctx
    ctx.requireRole('editor')
    const g = await loadGuide(db, ctx.params.guideId, true)
    if (b.slug && b.slug !== g.slug && (await guideSlugTaken(db, b.slug, g.id))) {
      throw badRequest('A guide with that slug already exists.', { slug: 'Taken' })
    }
    if (b.fileId !== undefined) await checkMedia(db, b.fileId, 'fileId')
    const [updated] = await db
      .update(guides)
      .set({ slug: b.slug, title: b.title, audience: b.audience, points: b.points, cta: b.cta, fileId: b.fileId, published: b.published, updatedAt: new Date() })
      .where(eq(guides.id, g.id))
      .returning()
    if (g.published || updated.published) await ctx.rebuild('content_change')
    await ctx.audit('guide.update', 'guide', g.id, `Edited guide "${updated.title}"`)
    return ok(guideOut(updated, (await requestCounts(db)).get(g.id) ?? 0))
  },

  async deleteGuide(ctx) {
    ctx.requireRole('editor')
    const g = await loadGuide(ctx.db, ctx.params.guideId, true)
    await ctx.db.delete(guides).where(eq(guides.id, g.id))
    if (g.published) await ctx.rebuild('content_change')
    await ctx.audit('guide.delete', 'guide', g.id, `Deleted guide "${g.title}"`)
    return noContent()
  },

  async requestGuide(ctx) {
    const { db, body: b, config } = ctx
    ctx.rateLimit('guide-request', 5, 3600)
    const g = await loadGuide(db, ctx.params.guideId, false)
    if (!(await ctx.services.captcha.verify(b.captchaToken, ctx.ip))) {
      throw badRequest('The CAPTCHA check failed. Try again.', { captchaToken: 'Invalid' })
    }
    const propertyId = b.address ? await findOrCreateProperty(ctx, b.address) : null
    await db.insert(guideRequests).values({
      guideId: g.id,
      guideTitle: g.title,
      name: b.name ?? '',
      email: b.email.toLowerCase(),
      role: b.role,
      address: b.address ?? '',
      message: b.message ?? '',
      propertyId,
    })
    const [file] = g.fileId ? await db.select().from(media).where(eq(media.id, g.fileId)) : []
    await sendQuietly(ctx, {
      to: b.email,
      subject: `Your BPAT guide: ${g.title}`,
      text: [
        `Hi${b.name ? ` ${b.name}` : ''},`,
        '',
        file ? `Here's the guide you asked for: ${file.url}` : `Thanks for asking about "${g.title}". Someone from BPAT will send it to you shortly.`,
        '',
        'If you have questions, just reply to this email.',
        '',
        'BPAT, the Bike Parking Alliance of Toronto',
      ].join('\n'),
    })
    if (config.teamInbox) {
      await sendQuietly(ctx, {
        to: config.teamInbox,
        subject: `Guide request: ${g.title}`,
        text: `${b.name || b.email} (${b.role}) asked for "${g.title}".${b.address ? `\nAddress: ${b.address}` : ''}${b.message ? `\n\n${b.message}` : ''}`,
      })
    }
    return accepted({ message: `Check your inbox for "${g.title}".` })
  },

  async listGuideRequests(ctx) {
    const { db, query } = ctx
    ctx.requireRole('editor')
    const g = await loadGuide(db, ctx.params.guideId, true)
    const page = readPage(query)
    const rows = await db
      .select()
      .from(guideRequests)
      .where(and(eq(guideRequests.guideId, g.id), query.followedUp === undefined ? undefined : eq(guideRequests.followedUp, query.followedUp)))
      .orderBy(desc(guideRequests.createdAt), desc(guideRequests.id))
      .limit(page.limit + 1)
      .offset(page.offset)
    const { data, nextCursor } = pageOf(rows, page)
    return ok({ data: await guideRequestsOut(db, data), nextCursor })
  },

  async updateGuideRequest(ctx) {
    ctx.requireRole('editor')
    const [r] = await ctx.db
      .update(guideRequests)
      .set({ followedUp: ctx.body.followedUp })
      .where(and(eq(guideRequests.id, ctx.params.requestId), eq(guideRequests.guideId, ctx.params.guideId)))
      .returning()
    if (!r) throw notFound('Guide request')
    await ctx.audit('guide_request.update', 'guide', r.guideId ?? '', `Marked a request from ${r.email} as ${r.followedUp ? '' : 'not '}followed up`)
    return ok((await guideRequestsOut(ctx.db, [r]))[0])
  },
}

// ---------------------------------------------------------------- redirects

async function redirectsOut(db: DB, rows: (typeof redirects.$inferSelect)[]) {
  const users = await s.usersById(db, rows.map((r) => r.createdById))
  return rows.map((r) => {
    const by = r.createdById ? users.get(r.createdById) : undefined
    return { id: r.id, from: r.from, to: r.to, permanent: r.permanent, createdBy: by ? s.userSummary(by) : null, createdAt: iso(r.createdAt) }
  })
}

const redirectHandlers: Record<string, Handler> = {
  async listRedirects(ctx) {
    ctx.requireRole('editor')
    return ok({ data: await redirectsOut(ctx.db, await ctx.db.select().from(redirects).orderBy(asc(redirects.from))) })
  },

  async createRedirect(ctx) {
    const u = ctx.requireRole('editor')
    const { from, to, permanent } = ctx.body
    const [taken] = await ctx.db.select({ id: redirects.id }).from(redirects).where(eq(redirects.from, from))
    if (taken) throw conflict(`${from} already redirects somewhere.`)
    const [r] = await ctx.db.insert(redirects).values({ from, to, permanent: permanent ?? true, createdById: u.id }).returning()
    await ctx.rebuild('content_change')
    await ctx.audit('redirect.create', 'redirect', r.id, `Redirected ${from} to ${to}`)
    return created((await redirectsOut(ctx.db, [r]))[0])
  },

  async deleteRedirect(ctx) {
    ctx.requireRole('editor')
    const [r] = await ctx.db.delete(redirects).where(eq(redirects.id, ctx.params.redirectId)).returning()
    if (!r) throw notFound('Redirect')
    await ctx.rebuild('content_change')
    await ctx.audit('redirect.delete', 'redirect', r.id, `Removed the redirect from ${r.from}`)
    return noContent()
  },
}

export const contentHandlers: Record<string, Handler> = {
  ...postHandlers,
  ...tagHandlers,
  ...mediaHandlers,
  ...teamHandlers,
  ...faqHandlers,
  ...guideHandlers,
  ...redirectHandlers,
}
