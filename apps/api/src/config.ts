export type Config = {
  env: 'development' | 'test' | 'production'
  port: number
  /** Postgres connection string. Leave unset to use an embedded PGlite database. */
  databaseUrl?: string
  /** Where PGlite keeps its files. 'memory://' keeps everything in memory (tests). */
  pgliteDir: string
  siteUrl: string
  adminUrl: string
  publicApiUrl: string
  allowedOrigins: string[]
  google?: { clientId: string; clientSecret: string; redirectUri: string }
  turnstileSecret?: string
  resendApiKey?: string
  emailFrom: string
  teamInbox?: string
  netlifyBuildHook?: string
  bikespaceApi: string
  /** Off by default, so local testing never creates real reports on BikeSpace. */
  bikespaceSubmit: boolean
  uploadsDir: string
  geocoderUrl: string
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const mode = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development'
  const port = Number(env.PORT ?? 8788)
  const publicApiUrl = env.PUBLIC_API_URL ?? `http://localhost:${port}`
  const google =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          redirectUri: env.GOOGLE_REDIRECT_URI ?? `${publicApiUrl}/v1/auth/google/callback`,
        }
      : undefined
  return {
    env: mode,
    port,
    databaseUrl: env.DATABASE_URL || undefined,
    pgliteDir: env.PGLITE_DIR ?? '.data/pglite',
    siteUrl: env.SITE_URL ?? 'https://bpat.ca',
    adminUrl: env.ADMIN_URL ?? 'http://localhost:5174',
    publicApiUrl,
    allowedOrigins: (env.ALLOWED_ORIGINS ?? 'https://bpat.ca,http://localhost:5173,http://localhost:5174')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    google,
    turnstileSecret: env.TURNSTILE_SECRET || undefined,
    resendApiKey: env.RESEND_API_KEY || undefined,
    emailFrom: env.EMAIL_FROM ?? 'BPAT <hello@bpat.ca>',
    teamInbox: env.TEAM_INBOX || undefined,
    netlifyBuildHook: env.NETLIFY_BUILD_HOOK || undefined,
    bikespaceApi: env.BIKESPACE_API ?? 'https://api.bikespace.ca/api/v2',
    bikespaceSubmit: env.BIKESPACE_SUBMIT === '1',
    uploadsDir: env.UPLOADS_DIR ?? 'uploads',
    geocoderUrl: env.GEOCODER_URL ?? 'https://nominatim.openstreetmap.org/search',
  }
}
