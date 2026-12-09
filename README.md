# BPAT engineering

Monorepo for the Bike Parking Alliance of Toronto. BPAT maps where Toronto is missing bike parking, makes the case to property owners, and helps get racks in the ground.

| Folder | What it is | Stack |
| --- | --- | --- |
| [`apps/web`](apps/web/README.md) | The public website at [bpat.ca](https://bpat.ca) | React, TypeScript, Vite, Tailwind |
| [`apps/whatsapp-agent`](apps/whatsapp-agent/README.md) | A WhatsApp bot that takes tasks and opens pull requests on this repo | Perl, on purpose |

Each app has its own README, dependencies, and commands. There's no shared tooling at the root yet. Engineering decisions, and the rules coding agents follow, are in [`AGENTS.md`](AGENTS.md).

## Quick start

```sh
cd apps/web
npm ci
npm run dev
```

## CI and deploys

- `.github/workflows/ci.yml` runs one job per app on every pull request and on pushes to `main`.
- Netlify builds the website from `apps/web`, as set in `netlify.toml`.

## Adding an app

Put it in `apps/<name>/` with its own README and tests, add a CI job for it in `.github/workflows/ci.yml`, and add a row to the table above.

Default stacks, which are also the ones the WhatsApp agent can check:

- **Python** for GIS and data work (geopandas, shapely, pyproj), with dependencies in `requirements.txt` and tests run by pytest.
- **TypeScript on Node 22** for HTTP services, with `lint`, `test`, and `build` scripts in `package.json`.

You can also text the WhatsApp agent and have it scaffold a new app for you.
