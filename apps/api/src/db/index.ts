import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzlePglite, type PgliteDatabase } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import type { Config } from '../config'
import * as schema from './schema'

export type DB = PgliteDatabase<typeof schema>

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

/**
 * Opens the database and brings its tables up to date.
 * Uses Postgres when DATABASE_URL is set (e.g. Neon), otherwise an embedded PGlite database,
 * so local development and tests need nothing installed.
 */
export async function openDb(config: Pick<Config, 'databaseUrl' | 'pgliteDir'>): Promise<{ db: DB; close: () => Promise<void> }> {
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl })
    const db = drizzlePg({ client: pool, schema, casing: 'snake_case' })
    await migratePg(db, { migrationsFolder })
    // Both drivers expose the same query builder; the type differs only in the driver it wraps.
    return { db: db as unknown as DB, close: () => pool.end() }
  }

  const memory = config.pgliteDir === 'memory://'
  if (!memory) mkdirSync(config.pgliteDir, { recursive: true })
  const client = memory ? new PGlite() : new PGlite(config.pgliteDir)
  const db = drizzlePglite({ client, schema, casing: 'snake_case' })
  await migratePglite(db, { migrationsFolder })
  return { db, close: () => client.close() }
}

export { schema }
