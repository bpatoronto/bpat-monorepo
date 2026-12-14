import { eq } from 'drizzle-orm'
import { schema } from '../db'
import type { Deps } from '../router'
import { wardFor } from './geo'
import { addressKey } from './util'

/**
 * The property at an address, created as a prospect if BPAT hasn't seen it before.
 * Rack requests and guide requests both call this, so outreach sees everything at one address.
 */
export async function findOrCreateProperty(
  deps: Pick<Deps, 'db' | 'state'>,
  address: string,
  at?: { lat: number; lng: number },
): Promise<string | null> {
  const key = addressKey(address)
  if (!key) return null
  const { db } = deps
  const ward = at ? await wardFor(deps, at.lat, at.lng) : null
  const [existing] = await db.select().from(schema.properties).where(eq(schema.properties.addressKey, key))
  if (existing) {
    await db
      .update(schema.properties)
      .set({ lastActivityAt: new Date(), ...(existing.lat == null && at ? { lat: at.lat, lng: at.lng, ward } : {}) })
      .where(eq(schema.properties.id, existing.id))
    return existing.id
  }
  const [row] = await db
    .insert(schema.properties)
    .values({ address: address.trim(), addressKey: key, lat: at?.lat, lng: at?.lng, ward })
    .returning({ id: schema.properties.id })
  return row.id
}

export const touchProperty = (deps: Pick<Deps, 'db'>, id: string | null) =>
  id ? deps.db.update(schema.properties).set({ lastActivityAt: new Date() }).where(eq(schema.properties.id, id)) : undefined

/** Sends an email without failing the request if the email provider is down. */
export async function sendQuietly(deps: Pick<Deps, 'services'>, message: { to: string; subject: string; text: string }) {
  try {
    await deps.services.email.send(message)
  } catch (e) {
    console.error('[email]', e)
  }
}
