import { defineConfig } from 'drizzle-kit'

// Only used to generate SQL migrations from src/db/schema.ts (npm run db:generate).
// The API applies them itself on startup.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  casing: 'snake_case',
})
