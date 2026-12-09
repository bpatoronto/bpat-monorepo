<img src="assets/logo.svg" width="96" alt="Cyclic logo: a pine-green app tile with a swirl that sweeps from dark to white">

# Cyclic

Cyclic is a software engineer that lives in WhatsApp. Text it a change to the website ("add Jane Doe to the team page as outreach lead") or a new project ("make a Python tool that turns BikeSpace reports into a GeoJSON heatmap grid"). It:

1. checks out a fresh git worktree of this repo from `BASE_BRANCH`,
2. lets Claude read, search, and edit the code, or create a new app in `apps/<name>/`,
3. installs dependencies and runs the checks for every app it touched,
4. commits, pushes a `cyclic/<id>-<slug>` branch, and opens a pull request with `gh`,
5. texts you the PR link.

A person still reviews and merges every PR. The agent never pushes to `main`.

**This is deliberately bad code.** It's one Perl file with a hand-rolled HTTP server and a TSV file for a database. The [crimes](#the-crimes) section lists what's wrong with it, so you can rewrite it properly.

## Requirements

- Perl 5.30 or later. The macOS system Perl (`/usr/bin/perl`) has every module it uses, and there's nothing to install.
- git, Node.js 22, and npm
- Python 3.10 or later with `venv`, for Python apps such as GIS tools. Set `PYTHON` in `.env` if `python3` isn't the one you want.
- [GitHub CLI](https://cli.github.com/), logged in (`gh auth status`). PRs are opened as you, and pushes use your git credentials.
- An Anthropic API key
- For WhatsApp: a Meta developer account and a tunnel such as `cloudflared` (`brew install cloudflared`) or ngrok

## Try it without WhatsApp

```sh
cd apps/cyclic
cp .env.example .env        # set ANTHROPIC_API_KEY, and BASE_BRANCH if needed (see below)
perl agent.pl --cli --dry-run "Change the footer email to hello@bpat.ca"
```

`--cli` prints the WhatsApp messages to your terminal instead of sending them. `--dry-run` stops after the commit and leaves the worktree in `var/worktrees/` so you can look at it. Drop `--dry-run` to push the branch and open a real PR.

**`BASE_BRANCH` must have the monorepo layout.** The agent works from `origin/<BASE_BRANCH>` and expects `apps/web` to exist. `main` has it.

## Hook it up to WhatsApp

1. At [developers.facebook.com](https://developers.facebook.com/), create an app and add the **WhatsApp** product. Under **API Setup** you get a test phone number. Copy its **Phone number ID** and the **access token** into `.env`. Add your own number as a recipient there.
2. Under **App settings > Basic**, copy the **App secret** into `WA_APP_SECRET`.
3. Make up a `WA_VERIFY_TOKEN`, put your number in `ALLOWED_NUMBERS`, and start the server:

   ```sh
   perl agent.pl
   ```

4. In another terminal, expose it:

   ```sh
   cloudflared tunnel --url http://localhost:8787
   ```

5. In the Meta dashboard, under **WhatsApp > Configuration > Webhook**, set the callback URL to `https://<your-tunnel>/webhook` and the verify token to your `WA_VERIFY_TOKEN`. Click **Verify and save**, then subscribe to the `messages` field.
6. Text the test number.

The temporary access token lasts 24 hours. For anything longer, create a system user token.

## Logo

- `assets/logo.svg` is the app icon.
- `assets/whatsapp-profile.png` (640×640) is the WhatsApp profile photo. Set it on the phone number's profile in WhatsApp Manager. WhatsApp crops it to a circle, and the swirl fits inside.

The swirl is drawn by `assets/make_logo.py`. To change it, edit the numbers at the top, then regenerate both files:

```sh
cd assets
python3 make_logo.py
echo '<body style="margin:0"><img src="logo-square.svg" width="640" style="display:block">' > render.html
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --hide-scrollbars \
  --window-size=640,640 --screenshot="$PWD/whatsapp-profile.png" "file://$PWD/render.html"
rm render.html
```

### Liquid Glass icon

`assets/Cyclic.icon` is a newer version of the logo for Apple's [Icon Composer](https://developer.apple.com/icon-composer/): one glass loop cut into three swoops, with hairline spokes laced like a bike wheel. Icon Composer adds the glass, and the icon adapts to Default, Dark, Clear and Tinted modes. `assets/logo-glass.png` (1024×1024) and `assets/whatsapp-profile-glass.png` (640×640, the round watchOS version) are exports of it.

`assets/make_icon.py` builds `Cyclic.icon`. To change the design, edit the numbers at the top, rebuild it, then export the PNGs with Icon Composer's `ictool`:

```sh
cd assets
pip install shapely
python3 make_icon.py
ICTOOL="/Applications/Icon Composer.app/Contents/Executables/ictool"
"$ICTOOL" Cyclic.icon --export-image --output-file logo-glass.png \
  --platform macOS --rendition Default --width 1024 --height 1024 --scale 1
"$ICTOOL" Cyclic.icon --export-image --output-file whatsapp-profile-glass.png \
  --platform watchOS --rendition Default --width 640 --height 640 --scale 1
```

The watchOS export has transparent corners. The committed copy fills them with the background pine, but WhatsApp crops to a circle, so either works.

## Talking to it

- Any message is a task: a website change, or a new tool or service. Questions and vague requests get a text reply and no PR.
- `status` lists the last few jobs.
- `help` explains the above.

Every message except `help` and `status` is a paid Claude API call. Each message starts a new job with no memory of earlier ones, so give it the whole task every time.

## What it can build

Besides changing existing apps, it can start new ones. Each new project goes in its own `apps/<name>/` folder with a README, tests, a CI job, and a row in the root README's table. The system prompt steers it to two stacks, because those are the ones it can check:

- **Python** for GIS and data work: geopandas, shapely, pyproj, and pyogrio. For example, gap analysis, heatmap grids, or cleaning BikeSpace exports into GeoJSON.
- **TypeScript on Node 22** for HTTP services, and for geometry code the website could share, such as Turf.

It knows about the BikeSpace API the Gap Map uses and the City of Toronto open data portal. It can't download anything itself, so it writes code that fetches data at runtime and tests against small hand-made fixtures. It doesn't set up hosting. New services come with instructions for running them locally.

## How it checks its work

`run_checks` works out what an app is from the files in it:

| App has | Setup | Checks |
| --- | --- | --- |
| `package.json` | `npm ci`, or `npm install` if there's no lockfile or `package.json` changed | whichever of the `lint`, `typecheck`, `test`, `build` scripts exist |
| `requirements.txt` or `pyproject.toml` | a `.venv`, then `pip install` | `compileall`, then `pytest` if there are `test_*.py` files |
| `*.pl` | none | `perl -c` |

Dependencies are reinstalled whenever their files change during a job, so the agent can add a package and use it right away. When it finishes, the bot runs the checks again itself on every app with changes. If any fail, the PR opens as a draft. `node_modules`, `.venv`, `__pycache__`, `.pytest_cache`, and `dist` are never committed, even on a branch whose `.gitignore` forgets them.

## Its tools

| Tool | What it does |
| --- | --- |
| `str_replace_based_edit_tool` | Anthropic's text editor tool: view, create, `str_replace`, insert |
| `search_code` | `git grep`, including files it created this job |
| `run_checks` | Installs dependencies and checks one app, or every app it changed |
| `git_diff` | Shows its own changes |
| `submit_work` | Title and summary for the commit and PR |

It can't run arbitrary commands, browse the web, or look at the site in a browser. The only packages it can install are the ones it lists in `package.json` or `requirements.txt`.

## Safety: not crimes, keep these

- **Webhook signatures.** Every POST must carry a valid `X-Hub-Signature-256` made with your app secret, or it's rejected.
- **Phone allowlist.** Messages from numbers outside `ALLOWED_NUMBERS` are ignored without a reply.
- **Path jail.** Every file path from the model is resolved, symlinks included, and must stay inside the job's worktree. `.git` and `.env` files are off limits.
- **No shell tool.** The model can only trigger the fixed setup and check commands in the table above.
- **Secrets stay out of child processes.** `.env` values are never put in the environment, and `npm` runs without the API keys or GitHub tokens.
- **PRs only.** Work lands on a new branch and waits for review.
- **Binds to 127.0.0.1.** Only the tunnel can reach it.

One hole remains, and building new apps makes it wider. The checks run code the agent wrote: npm scripts, build config, tests, and any package it chose to install from npm or PyPI. Anyone in `ALLOWED_NUMBERS` can therefore run code on whatever machine hosts the agent. Only add people you'd hand your laptop to. A real sandbox (crime 8) fixes this.

## The crimes

Each one is tagged `CRIME #n` in `agent.pl`.

| # | Crime | What good looks like |
| --- | --- | --- |
| 1 | It's Perl, one 1,100-line file, and every function shares global state (`%CFG`, `%RUNNING`) | A typed language, modules, and config passed in explicitly |
| 2 | A hand-rolled HTTP/1.1 server on a raw socket. It handles one request at a time, and a slow client blocks everyone for 10 seconds | A real HTTP framework (Hono, Fastify, or similar) |
| 3 | A fork per job and no queue. When `MAX_JOBS` are running, new tasks are turned away | A job queue with workers, retries, and cancellation |
| 4 | The database is `var/jobs.tsv`, appended to by several processes, and the last line wins | SQLite or Postgres, with a schema |
| 5 | Every job installs dependencies from scratch: a fresh `npm ci`, a fresh `.venv`, a fresh `pip install` of geopandas | Cached dependencies, or a prebuilt image |
| 6 | No streaming. Each Claude call is one blocking HTTP request that can take minutes | Streaming responses, so progress shows up as it happens |
| 7 | No context management. The whole transcript is resent every turn until `MAX_TURNS` | Compaction or context editing, and a token budget |
| 8 | The sandbox is path checks plus not giving the model a shell | A container or VM per job, so it can safely have a real shell and run tests |
| 9 | Progress updates are throttled by dropping all but the newest note every 45 seconds | Edit one status message, or batch the notes |
| 10 | Retries are a hand-rolled exponential backoff loop | The Anthropic SDK, which retries for you |
| 11 | Replies over WhatsApp's 4096-character limit are cut off | Split long replies, or link to the PR |
| 12 | Features are switched on by a regex on the model name | Config per model, or the Models API |
| 13 | Logging is emoji printed to STDERR | Structured logs with a job id on every line |
| 14 | No memory. "Now make it blue" after a PR opens starts an unrelated job | A WhatsApp thread maps to a session, and follow-ups push to the same PR |
| 15 | No tests. CI runs `perl -c` and calls it a day | Unit tests for the tools and path jail, and a fake Claude API for the loop |
| 16 | It runs on your laptop behind a tunnel and stops when the laptop sleeps | Deploy it somewhere that stays up |
| 17 | It guesses how to check an app by sniffing for `package.json` or `requirements.txt` | Each app declares its own checks, or a monorepo tool (Turborepo, Nx, moon) runs them |

**A rewrite in one line:** TypeScript with the Anthropic SDK's tool runner (or [Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview), which hosts the loop and a sandbox for you), a real web framework, a queue, SQLite, a container per job, and one session per WhatsApp thread.

## Files

```text
apps/cyclic/
|-- agent.pl          # all of it
|-- .env.example      # copy to .env
|-- assets/           # the logo and WhatsApp profile photo, in SVG and Liquid Glass (Cyclic.icon), and the scripts that draw them
`-- var/              # gitignored, created on first run
    |-- jobs.tsv      # the "database"
    |-- next_id       # job counter
    |-- seen.txt      # WhatsApp message ids already handled
    |-- logs/         # full Claude transcript per job (job-<id>.json), good for studying the loop
    `-- worktrees/    # one git worktree per running job
```
