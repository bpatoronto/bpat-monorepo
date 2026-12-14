// Lets someone sign in as an admin, and prints a session cookie so you can call team endpoints
// locally without setting up Google sign-in.
//
//   npm run seed -- you@example.com
import { eq } from 'drizzle-orm'
import { createSession } from '../src/auth'
import { loadConfig } from '../src/config'
import { openDb, schema } from '../src/db'

const email = process.argv[2]?.toLowerCase()
if (!email?.includes('@')) {
  console.error('Usage: npm run seed -- you@example.com')
  process.exit(1)
}

const { db, close } = await openDb(loadConfig())
let [user] = await db.select().from(schema.users).where(eq(schema.users.email, email))
if (user) {
  ;[user] = await db.update(schema.users).set({ role: 'admin', deletedAt: null }).where(eq(schema.users.id, user.id)).returning()
} else {
  ;[user] = await db.insert(schema.users).values({ email, role: 'admin' }).returning()
}
const token = await createSession(db, user.id)
console.log(`${email} is an admin. A session for local testing:\n`)
console.log(`  curl -H "Cookie: bpat_session=${token}" http://localhost:8788/v1/auth/me\n`)
await close()
