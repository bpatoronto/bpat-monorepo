import { randomUUID } from 'node:crypto'
import { and, eq, lte } from 'drizzle-orm'
import { schema } from '../db'
import type { Deps } from '../router'

/** Publishes scheduled posts whose time has come, then rebuilds bpat.ca once. */
export async function publishDuePosts(deps: Deps) {
  const { db } = deps
  const due = await db
    .update(schema.posts)
    .set({ status: 'published', publishedAt: new Date() })
    .where(and(eq(schema.posts.status, 'scheduled'), lte(schema.posts.publishAt, new Date())))
    .returning({ id: schema.posts.id })
  if (!due.length) return 0
  const id = randomUUID().replace(/-/g, '').slice(0, 24)
  await db.insert(schema.builds).values({ id, status: 'queued', trigger: 'schedule' })
  try {
    await deps.services.netlify.triggerBuild()
  } catch (e) {
    console.error('[netlify]', e)
    await db.update(schema.builds).set({ status: 'failed', finishedAt: new Date() }).where(eq(schema.builds.id, id))
  }
  return due.length
}
