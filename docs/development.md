# Local development

Running agent-tasks against a local stack: backend on `:3001`, frontend on `:3000`, Postgres in Docker.

## Quick start (Docker)

```bash
git clone https://github.com/LanNguyenSi/agent-tasks.git
cd agent-tasks
cp .env.example .env
echo "SESSION_SECRET=$(openssl rand -hex 32)" >> .env   # required, >= 32 chars
make dev-docker     # docker compose up: db + redis + backend + frontend
```

Then open http://localhost:3000.

The Docker quick start is a development stack (`NODE_ENV=development`). Set `TRUSTED_PROXY_HOPS=0` in `.env` when no reverse proxy is in front of the backend (see [architecture.md](architecture.md#security-model)).

`docker-compose.yml` brings up Postgres 16, the backend (Hono on `:3001`), the frontend (Next.js on `:3000`), and Redis. The redis container always starts, but the backend uses it only when `REDIS_URL` is set and otherwise falls back to an in-memory cache. Every published port binds the host side to `127.0.0.1` (dev credentials, and Redis has no auth), so the stack serves `localhost` on this machine only; it is not a self-hosting path, which is what `docker-compose.prod.yml` is for.

## Quick start (host)

```bash
cp .env.example .env
echo "SESSION_SECRET=$(openssl rand -hex 32)" >> .env   # required, >= 32 chars
docker compose up -d db   # or point DATABASE_URL at any reachable PostgreSQL
make install       # install all workspace deps
make setup         # prepare .env + generate Prisma client
make db-push       # sync schema to the configured DB
make dev           # backend + frontend in one terminal
```

`make db-push` and the backend dev script (`make dev`, `make dev-backend`) load the root `.env` themselves, so nothing needs exporting first; a variable already set in your shell takes precedence over the file. Both parse `.env` with Node's dotenv rules, not shell rules (no `$` expansion, an unquoted ` #` starts a comment), and print a one-line notice when there is no `.env`. The backend dev script uses Node's `--env-file-if-exists`, which needs Node 22.9 or newer (the repository `engines` field asks for 22.13 or newer, the range ESLint 10 supports). The Docker development backend (bind mount plus `npm run dev`) therefore also reads the root `.env` for variables the compose file does not set. Other ways of starting the backend (`npm run start`, `node dist/server.js`) do not read `.env`, and neither does the Prisma CLI when you run it directly: export the variables first (`set -a; . ./.env; set +a`). Set `TRUSTED_PROXY_HOPS=0` in `.env` when no reverse proxy is in front of the backend.

Or run them in separate terminals:

```bash
make dev-backend
make dev-frontend
```

## Make targets

| Target | Purpose |
|--------|---------|
| `make install` | Install workspace dependencies |
| `make setup` | Prepare `.env` and generate Prisma client |
| `make db-generate` | Generate the Prisma client |
| `make db-push` | Push the schema to the configured database |
| `make dev` | Run backend + frontend locally (one terminal) |
| `make dev-backend` | Run only the backend |
| `make dev-frontend` | Run only the frontend |
| `make dev-docker` | Start the full dev stack in Docker |
| `make docker-up` / `make docker-down` / `make docker-logs` | Manage the Docker dev stack |
| `make build` | Build all workspaces |
| `make test` | Run the frontend, cli and backend test suites (backend tests need PostgreSQL, see [Running tests](#running-tests)) |
| `make typecheck` | Run TypeScript checks |
| `make lint` | Run lint checks |
| `make ci` | Run the core CI checks locally: typecheck, lint, the `make test` suites and the build. Only CI runs the test typechecks, the mcp-server and mcp-bridge suites, the coverage runs, the vendored-fonts guard, the evidence-ledger load check and the Node 26 frontend leg |
| `make clean` | Remove local build artifacts |

## Running tests

Backend tests need a reachable PostgreSQL database whose name contains `test` as a separate part, bounded on each side by the start or end of the name, `_` or `-` (for example `agent_tasks_test`; `testdb` is refused); each run creates and drops its own schema in it. With the Docker database running, create the test database once and run the suites with the variables CI sets:

```bash
docker compose exec db createdb -U agent_tasks agent_tasks_test
NODE_ENV=test \
DATABASE_URL=postgresql://agent_tasks:agent_tasks@localhost:5432/agent_tasks_test \
SESSION_SECRET="$(openssl rand -hex 32)" \
make test
```

`GROUNDING_TEST_DATABASE_URL` can name the test database instead of `NODE_ENV=test` plus `DATABASE_URL`. `make test` covers frontend, cli and backend; `mcp-server` and `mcp-bridge` have their own `npm run test --workspace=<package>`.

## Configuration

The backend validates its environment at startup (`backend/src/config/index.ts`); a few variables are read directly by the module that uses them. `.env.example` lists the common ones.

| Variable | Required / default | Purpose |
|----------|--------------------|---------|
| `DATABASE_URL` | required | PostgreSQL connection URL |
| `SESSION_SECRET` | required, at least 32 characters | Signs session tokens |
| `NODE_ENV` | `development` | `development`, `test` or `production`; with `production`, the `ALLOW_UNSIGNED_WEBHOOKS` opt-in is ignored by both webhook receivers (see [architecture.md](architecture.md#security-model)) |
| `PORT` | `3001` | Backend port |
| `BACKEND_URL` | `http://localhost:3001` | Public backend origin, used for the OIDC callback URL |
| `FRONTEND_URL` | `http://localhost:3000` | Redirect target after login |
| `CORS_ORIGINS` | `http://localhost:3000` | Comma-separated allowed origins: the CORS allowlist, and the list a cookie request must match: a state-changing request with the session cookie, no Bearer credential and a non-listed `Origin` header (`null` and empty included) is 403 |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | empty | GitHub OAuth login, connect and repo sync |
| `GITHUB_WEBHOOK_SECRET` | empty | Webhook signature secret, see [webhook-setup.md](webhook-setup.md). Empty means the webhook receiver answers `401` to every delivery unless the opt-in below is set; the legacy receiver and, with grounding enabled (`GROUNDING_RUNTIME_CONFIG` with `enabled: true`), the grounding receiver that serves that path instead follow the same rule |
| `ALLOW_UNSIGNED_WEBHOOKS` | unset | Local development only: the exact value `true` lets the webhook receiver (legacy or grounding) accept unsigned deliveries while `GITHUB_WEBHOOK_SECRET` is empty and `NODE_ENV` is not `production`; ignored in production and when a secret is set |
| `SSO_ENCRYPTION_KEY` | empty | Required before an SSO connection can be created, see [enterprise-sso.md](enterprise-sso.md) |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | empty (key derived from `SESSION_SECRET`) | Key material for the AES-256-GCM encryption of stored GitHub OAuth tokens. Whitespace-only counts as empty; a set value is trimmed and must be at least 32 characters or the backend refuses to start. Changing the value in effect makes stored tokens unreadable, see [self-hosting.md](self-hosting.md#github-token-encryption) |
| `ALLOWED_GITHUB_LOGINS` | empty (any verified GitHub user) | Comma-separated logins the identity-broker endpoint `POST /api/auth/register-from-project-pilot` may provision |
| `ALLOW_REGISTRATION` | empty (open) | `false` stops new accounts from being created by `POST /api/auth/register`, the first GitHub sign-in, `POST /api/auth/register-from-project-pilot` and the first SSO login of a new user; existing users still sign in. Any value other than `true`/`false` (any case) refuses startup, see [self-hosting.md](self-hosting.md#closing-registration) |
| `TRUSTED_PROXY_HOPS` | `0` (`.env.example` ships `0`; the prod compose file defaults to `1`) | Number of reverse proxies in front of the backend; the rate limiter reads the client address that many `X-Forwarded-For` entries from the right |
| `REDIS_URL`, `REDIS_KEY_PREFIX` | unset, `agent-tasks:` | Optional shared cache; in-memory without `REDIS_URL` |
| `IDEMPOTENCY_TTL_DAYS` | `30` | Retention of the idempotency dedup tables before the 6-hourly sweep prunes them |
| `ORPHANED_CLAIM_SWEEP_ENABLED` | unset (on) | `false` (any letter case) turns off the 15-minute run that releases claims whose holder has no access to the project any more (see [v2-api.md](v2-api.md), team member removal). Unset, empty or `true` leave it on; any other value leaves it on and is logged. Read from the process environment, not validated at startup; the prod compose file forwards it (empty when unset) |
| `GROUNDING_RUNTIME_CONFIG` | empty | Grounding runtime configuration, see [grounding-migration.md](grounding-migration.md) |
| `AGENT_TASKS_DISABLE_GROUNDING` | unset | `1` disables the grounding-wrapper session that pickup and start attach to debug-flavoured tasks |
| `LOG_LEVEL` | `info` in production, `debug` otherwise | Backend log level |
| `UPLOAD_DIR` | `./uploads` | Attachment storage directory, see [attachments.md](attachments.md) |
| `ATTACHMENT_MAX_COUNT_PER_TASK`, `ATTACHMENT_MAX_TOTAL_BYTES_PER_TASK` | `20`, 50 MiB | Per-task attachment caps, see [attachments.md](attachments.md) |
| `ARTIFACT_MAX_COUNT_PER_TASK`, `ARTIFACT_MAX_TOTAL_BYTES_PER_TASK` | `100`, 50 MiB | Per-task artifact caps, see [artifacts.md](artifacts.md) |
| `WEBHOOK_ALLOWED_PRIVATE_HOSTS` | empty | Hosts exempt from the private-address check on notification webhooks, see [notification-webhooks.md](notification-webhooks.md) |
| `ANTHROPIC_API_KEY`, `AGENT_TASKS_REWRITE_MODEL` | unset, `claude-haiku-4-5` | Suggest-rewrite helper, see [llm-rewrite-helper.md](llm-rewrite-helper.md) |
| `NEXT_PUBLIC_API_URL` (frontend) | `http://localhost:3001` | Backend origin for browser calls; baked in at `next build` |
| `API_URL` (frontend) | `http://localhost:3001` | Backend origin for the server-side GitHub login and connect redirects. The redirect lands in the browser, so the value must be browser-addressable whenever those frontend routes are reached; in the prod compose stack Traefik's `/api` router sends `/api/auth/github*` to the backend, so the frontend routes are not used there and the compose value (`http://backend:3001`) never becomes a redirect target (see `docs/self-hosting.md`) |

### Startup failures

- `Invalid configuration: ...`: a required variable is missing or invalid (for example `SESSION_SECRET` shorter than 32 characters).
- `Backend startup refused: grounding configuration or database prerequisites unavailable`: `GROUNDING_RUNTIME_CONFIG` is invalid or the database is not ready.

Once the backend runs, `GET /api/health` reports the database status.

## Stack

- **Frontend:** Next.js 15 (React 19, App Router)
- **Backend:** Hono + Node.js
- **Database:** PostgreSQL + Prisma
- **Auth:** Email/Password + GitHub OAuth login (`/api/auth/github`) + GitHub connect for existing accounts (`/api/auth/github/connect`) + team-scoped OIDC SSO (humans) + API tokens with scopes (agents)

See [docs/architecture.md](architecture.md) for the repository layout and module boundaries.

## Content-Security-Policy

The frontend sends a `Content-Security-Policy-Report-Only` header (set in
`frontend/src/middleware.ts`) on every response except its own static/image
assets and the app's `/icon.svg` route. It's report-only: violations show
up in the browser console, but nothing is blocked yet. `script-src` is
`'self'` plus a per-request nonce (covers the RSC-hydration scripts
Next.js itself injects) plus a sha256 hash of the one inline script the
app renders (`THEME_INIT_SCRIPT` in `frontend/src/lib/theme.ts`, injected
in `layout.tsx`); `style-src` allows `'unsafe-inline'` because React's
`style={{...}}` prop compiles to an inline style attribute, which CSP
hash/nonce sources don't cover. `img-src` allows
`https://avatars.githubusercontent.com` for GitHub-connect avatars; a
team-scoped SSO deployment must add its own IdP's avatar origin (wherever
the OIDC `picture` claim resolves to) before the enforce flip, or
SSO-linked avatars will be blocked once the header stops being
report-only, and live verification of the policy must be re-run with a
GitHub-linked user before shipping. See the module doc in
`frontend/src/lib/csp.ts` for the full directive-by-directive rationale.

The per-request nonce requires per-request dynamic rendering: Next.js only
applies the nonce to its own injected inline scripts when the route isn't
statically prerendered, so `frontend/src/app/layout.tsx` forces every route
dynamic (see the `await headers()` comment there). This is inherent to
nonce-based CSP, not specific to this app, and is accepted here because
every page is a client-side dashboard served with no CDN in front of it --
the trade-off removed what had been a year-long public cache lifetime on
otherwise-authenticated shells, which was a bigger problem than losing
static prerendering.

Enforcing the policy (switching the header to `Content-Security-Policy`,
which will actually block violating requests) is a follow-up task, done
once report-only has run clean in production for a burn-in period. It is
not done yet. There is no `report-uri`/`report-to` collector wired up in
this task, so violations only ever surface in an end user's own browser
console -- there is no server-side visibility into report-only violations
today. Until a collector exists (a prerequisite worth adding as part of
the enforce-flip follow-up), "burn-in" means whoever flips the header
manually spot-checks the browser console on a handful of named pages
(the dashboard, a task detail page, and `/auth`) rather than watching an
aggregate violation count.

Changing the API origin (`NEXT_PUBLIC_API_URL`, which also feeds
`connect-src`) requires rebuilding the frontend image: it's a build-arg
baked into the static output at `next build` time, not something that can
be swapped by changing an environment variable on an already-built
container.

## Contributing

1. Fork the repo.
2. Create a feature branch (`git checkout -b feat/my-feature`).
3. Make your changes and ensure `make ci` passes (backend tests need PostgreSQL, see [Running tests](#running-tests)).
4. Open a pull request.
