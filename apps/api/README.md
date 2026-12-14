# BPAT API

The backend behind [bpat.ca/api-docs](https://bpat.ca/api-docs): a CMS for the site (blog, team page, FAQ, guides, redirects), outreach tracking (rack requests, properties, sign-ups), and map data (BikeSpace reports, City racks, gap scores, ward stats, vector tiles).

It isn't deployed yet. It runs locally, and its tests cover every endpoint.

## How it's built

**The spec is the source of truth.** [`openapi.yaml`](openapi.yaml) defines all 84 operations. On startup the API reads it and builds its routes and request validation from it, so the code can't drift from the docs:

- Routes, path and query parameters, and request bodies are validated against the spec before a handler runs.
- Every `operationId` must have a handler, and every handler must be in the spec, or the server won't start.
- In tests, every response is checked against the spec too: an undeclared status code or a wrong field fails the test.

To add or change an endpoint, edit `openapi.yaml` first, then the handler in `src/handlers/`.

| Piece | Choice |
| --- | --- |
| HTTP | [Hono](https://hono.dev) on Node 22 |
| Validation | Ajv, compiled from the spec's JSON Schemas |
| Database | Postgres through [Drizzle](https://orm.drizzle.team). Locally and in tests, [PGlite](https://pglite.dev), an embedded Postgres, so nothing needs installing |
| Sign-in | Google, via [arctic](https://arcticjs.dev), with sessions stored in the database (no JWTs) |
| Images | sharp: resized to 1600 px and converted to WebP |
| Map | h3-js for the hexagon grid, Turf for wards, geojson-vt and vt-pbf for tiles |
| Tests | Vitest, against the real app and an in-memory database |

```text
apps/api/
|-- openapi.yaml        # the contract; /api-docs on the website renders this file
|-- drizzle/            # SQL migrations, generated from src/db/schema.ts
|-- scripts/            # seed, import-wards, import-racks, sync-bikespace
|-- src/
|   |-- router.ts       # spec -> routes, validation, sign-in checks, response checks
|   |-- handlers/       # content, outreach, mapdata, accounts
|   |-- lib/            # gaps, tiles, sync, geo, TipTap -> HTML, helpers
|   |-- db/             # schema and connection
|   |-- services.ts     # Google, email, CAPTCHA, storage, BikeSpace, geocoder, Netlify
|   `-- server.ts       # local server and background jobs
`-- test/               # one scenario that calls all 84 operations
```

## Run it

```sh
cd apps/api
npm ci
npm test                          # 37 tests, about 2 seconds

npm run import:wards              # Toronto's 25 ward boundaries, from open.toronto.ca
npm run import:racks              # ~17,000 City racks and rings (run wards first)
npm run sync:bikespace            # every BikeSpace report (read-only)
npm run seed -- you@example.com   # makes you an admin and prints a session cookie
npm run dev                       # http://localhost:8788
```

Data lives in `.data/pglite` (gitignored). Delete that folder to start over.

Team endpoints need the session cookie from `npm run seed`. Requests that change data also need an `Origin` header, like a browser sends, because of the CSRF check:

```sh
curl -H "Cookie: bpat_session=..." -H "Origin: http://localhost:5173" \
  -X POST http://localhost:8788/v1/site/rebuild
```

Every external service is optional locally. See [`.env.example`](.env.example):

- **Google sign-in** is off until `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. Use `npm run seed` instead.
- **Email** is logged instead of sent until `RESEND_API_KEY` is set.
- **CAPTCHA:** without `TURNSTILE_SECRET`, the public forms accept the token `dev`.
- **Reports** submitted through the API are only passed on to BikeSpace when `BIKESPACE_SUBMIT=1`, so local testing never creates real reports.
- **Rebuilding bpat.ca** needs `NETLIFY_BUILD_HOOK`. Without it, builds are recorded but nothing is triggered.

## What it doesn't do yet

- **It isn't hosted.** The plan was Neon for Postgres (set `DATABASE_URL`) and Netlify Functions for the API, but there's no deploy config yet.
- **It assumes one server.** Rate limits, caches and the hourly sync live in memory, and scheduled posts are published by a timer in `server.ts`. Several instances, or serverless, would need shared storage and scheduled functions.
- **Uploads go to local disk.** Production needs object storage (Netlify Blobs, S3, R2) behind the same `storage` interface.
- **There's no admin app.** Everything is API-only for now.
- **Councillor names** aren't imported, since the City's ward data doesn't include them.
- **Gap scores are a first guess.** Demand is reports plus three times each open request; supply is rack spaces.
