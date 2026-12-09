# Agent guide

Read this before you change anything in this repo. It's for coding agents (Cyclic, Claude Code and any other) and for people new to the repo. It records the decisions that the code doesn't explain on its own. [README.md](README.md) lists the apps, and each app's README has its commands, routes and design rules.

## Decisions

### The blog and CMS are custom and built by hand (2026-12-08)

BPAT's content, starting with blog posts, will come from a CMS and a backend that the maintainers write themselves.

- Don't store posts in the repo as Markdown or MDX, and don't add a hosted or git-based CMS such as Sanity, Contentful or Decap.
- Don't write the backend or the CMS. If a task asks for them, say in plain text that the maintainers are building them. Explaining, reviewing and answering questions about them is fine.
- Until the backend exists, `apps/web/src/pages/BlogsPage.tsx` reads practice data from JSONPlaceholder.

Why: building them is a learning project for the maintainers.

### apps/api is a placeholder that will be deleted (2026-11-30)

An agent generated `apps/api` from the draft spec in `apps/api/openapi.yaml`, as a stand-in. It isn't deployed. It will be deleted before the real backend is written.

- Don't build on it, extend it or point the website at it.
- Deleting it means removing `apps/api`, its job in `.github/workflows/ci.yml`, its row in `README.md`, the `../api/openapi.yaml` entries in `apps/web/vite.config.ts` and the ignore rule for it in `netlify.toml`. Then point `apps/web/src/pages/ApiDocsPage.tsx` at the new spec, or remove Scalar.
- Keep the hash-link fix in `apps/web/src/App.tsx` (ScrollManager uses `getElementById`). It isn't part of the placeholder.

Why: the real backend is the hand-built one in the decision above.

### Cyclic is rough on purpose (2026-11-29)

`apps/cyclic` is written badly on purpose. Each flaw is tagged `CRIME #n` in `agent.pl` and listed in its README. The maintainers will rewrite it by hand.

- Don't fix the crimes or rewrite it. New features are fine when asked for, in the same style.
- Any change keeps the safety features: the webhook signature check, the sender allowlist, the path jail, no shell tool, and output only as pull requests.

Why: the rewrite is a learning project for the maintainers.

## Adding a decision

Add a dated section under Decisions: what was decided, why, and what agents should do differently. Delete sections that no longer apply. This repo is public, so keep personal details out.
