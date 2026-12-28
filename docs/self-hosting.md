# Self-hosting on a server

`docker-compose.prod.yml` runs the production stack (`db`, the one-shot
`migrate`, `backend`, `frontend`). This page covers the parts the compose
file deliberately leaves to the operator: the external Traefik proxy the
file assumes, rotating the database passwords once the stack is live, and
what to watch after a deploy. The deploy runbook and the prod runtime
reference: [docs/okf/deploy.md](okf/deploy.md). Backups, restore and
the destructive-schema procedure: [docs/ops-backups.md](ops-backups.md).
Restoring onto a newly provisioned host after the old one is lost:
[Restoring on a new host](ops-backups.md#restoring-on-a-new-host).
Set up the nightly backup on a new install: [Backups](#backups).

All commands run from the deployment directory on the server, where
`docker-compose.prod.yml` and its `.env` live. Always pass
`-f docker-compose.prod.yml`: the file has its own project name
(`agent-tasks`) and a bare `docker compose` command in the same directory
uses the dev file instead. Set `APP_DOMAIN` in the `.env` to the domain
you own (the compose default is the current production host).

## Prerequisite: an external Traefik

The prod file ships no proxy. Both app services carry Traefik router
labels and join an `external: true` network named `traefik`, so before
the first `docker compose -f docker-compose.prod.yml up -d --build` you
need all of this in place:

1. **The network**: `docker network create traefik` (compose looks the
   name up literally and `up` fails with
   `network traefik declared as external, but could not be found` when
   it is missing).
2. **A Traefik instance** (v2 or v3) attached to that network, with the
   names the labels hard-code:
   - an entrypoint named `websecure` listening on 443 (the routers set
     `entrypoints: websecure`);
   - an ACME certificate resolver named `letsencrypt` (the routers set
     `tls.certresolver: letsencrypt`), configured with your email and a
     persistent storage file for the certificates, so `APP_DOMAIN` gets
     a certificate;
   - an HTTP entrypoint on port 80 that redirects to `websecure`
     (Traefik answers ACME HTTP-01 challenge requests on that entrypoint
     before the redirect applies, so the certificate request still works).
3. **DNS**: an A (and/or AAAA) record for `APP_DOMAIN` pointing at the
   server, since the router rules match on ``Host(`${APP_DOMAIN}`)`` and
   Let's Encrypt validates that name.

Then check the config and the route:

```bash
# Compose-file validation (YAML, interpolation). The external network is
# not checked here; `up` checks it.
docker compose -f docker-compose.prod.yml config --quiet

# After the stack is up: the frontend route and the API health route,
# both through Traefik.
curl -fsS https://<APP_DOMAIN>/
curl -fsS https://<APP_DOMAIN>/api/health
```

## Rotating the database password

The `POSTGRES_PASSWORD` in the deployment `.env` is only read by the
Postgres image when it initializes an empty data directory, i.e. on the
first start against the `agent_tasks_postgres` volume. On every later
start the container ignores it: the accepted password is whatever the
database role actually holds. Editing `.env` alone therefore does not
rotate anything until the role is changed inside the database, and
editing it before the role is changed breaks auth for every service that
reads it (`migrate` and any `backend` running as the owner role; see the
recovery steps below).

Rotate in this order, as one short procedure:

1. Change the role password in the running database first:

   ```bash
   docker compose -f docker-compose.prod.yml exec db \
     psql -U agent_tasks -d agent_tasks \
     -c "ALTER USER agent_tasks WITH PASSWORD '<new-password>';"
   ```

2. Then write the same value to `POSTGRES_PASSWORD` in the deployment
   `.env`. The value is interpolated into the `DATABASE_URL` strings, so
   keep it URL-safe (reserved characters such as `@ : # / ? %` break the
   URL), and free of `$` and backticks, which the double-quoted shell
   string in step 1 would expand.
3. Then apply it, right after steps 1 and 2 (until then the running
   backend still holds the old password, so new database connections
   fail and `/api/health` can answer 503): `docker compose -f docker-compose.prod.yml up -d`.
   The changed interpolation recreates `db`, `migrate` and `backend`
   (`frontend`, which depends on `backend`, may be recreated too; a short database outage while `db` restarts); Postgres restarts
   without re-initializing, so the volume and data are untouched and
   the containers now carry the new value.

**agent-relay does not undo this.** Its automatic rollback is a
`git reset --hard` of the deploy checkout plus a rebuild and
`docker compose up -d` (`docs/ops-backups.md`, "Applying a destructive
schema change"); the deployment `.env` is not tracked by git, so a
rollback never reverts it. The file keeps the new password across any
rollback, which is another reason to change the role first: with that
order, every rollback endpoint still has a `.env` that matches the
database.

**The optional runtime role works the same way.** If the deployment sets
`POSTGRES_APP_USER` / `POSTGRES_APP_PASSWORD` (the backend then connects
as that role, see the backend `DATABASE_URL` in `docker-compose.prod.yml`
and the "Runtime database role" section of `docs/grounding-migration.md`),
rotate it with the same three steps, and in step 1 name that role:
`ALTER USER "<POSTGRES_APP_USER>" WITH PASSWORD '<new-password>'`
(unset `POSTGRES_APP_USER` means the backend uses the owner role, so the
owner rotation above already covers it). Then update
`POSTGRES_APP_PASSWORD` in `.env` and `up -d`.

**Recovery when the rotation already broke auth** (`password
authentication failed`, Prisma `P1000`, `migrate` failing so `backend`
does not start): the role's actual password is the source of truth, so
fix the side that is stale.

- `.env` was edited before the `ALTER USER`: put the old working password
  back in `.env`, `docker compose -f docker-compose.prod.yml up -d`, then
  redo the rotation in the order above.
- The `ALTER USER` ran but `.env` was not updated: write the new password
  into `.env` and `up -d`.
- Both values are lost: the local socket inside the `db` container needs
  no password (that is how the backup steps in `docs/ops-backups.md`
  connect), so run the `exec ... psql -U agent_tasks` command above to
  set a known password, then sync `.env` to it and `up -d`.

## Unhealthy containers: watch the endpoints yourself

The `backend` and `frontend` healthchecks feed two consumers: the
container's health status (`docker ps`, `docker inspect`) and Traefik's
routing decision, since the Docker provider only routes `healthy`
containers. That is a mitigation, not a recovery:

- **Docker never restarts an unhealthy container.** `restart:
  unless-stopped` reacts to the process exiting only. A process that
  keeps running but stops answering (a hung Next.js server, a wedged
  Node event loop) stays `running` + `unhealthy` forever: the probe
  settings turn it unhealthy within tens of seconds, Traefik de-routes
  it (the public site answers 404; the API drops out of the router), and
  because the hung process never answers again there is no successful
  probe to bring it back. Nothing restarts it on its own.
- **What this repo requires of the operator**: run an external uptime
  probe that checks `https://<APP_DOMAIN>/` and
  `https://<APP_DOMAIN>/api/health` and alerts you, so a de-route that
  does not clear gets a human, or run your own autoheal-style mechanism
  that restarts containers Docker marks unhealthy. Shipping either one
  is out of scope for this repo; `docs/okf/deploy.md` likewise ships no
  post-deploy verification.

A crash loop (the process exits) is different: `restart:
unless-stopped` brings that container back, and the route reappears with
its first successful probe.

## GitHub token encryption

The GitHub OAuth token of every connected user (`users.githubAccessToken`)
is stored encrypted: AES-256-GCM, one random IV per value, kept as
`v1:<iv>:<tag>:<ciphertext>`. The backend decrypts it in memory for each
GitHub call made on a user's behalf (PR create and merge, repo sync, the
health probe); no response or log line carries it. The OIDC client secrets
of SSO connections are a separate store with their own key
(`SSO_ENCRYPTION_KEY`, `docs/enterprise-sso.md`) and are not affected.

**Key.** `GITHUB_TOKEN_ENCRYPTION_KEY` when it is set and not empty,
otherwise `SESSION_SECRET`. A whitespace-only value counts as empty. A set
value is trimmed (the trimmed value is the key material, so a padded value
equals the unpadded one) and must be at least 32 characters, the same floor
as `SESSION_SECRET`; a shorter value makes the backend refuse to start.
`SESSION_SECRET` itself is used exactly as given, without trimming. Either value goes through HKDF-SHA256 with a
fixed purpose string, so the AES key is never the session secret itself.
`docker-compose.prod.yml` forwards the variable with an empty default.

**Upgrade.** Tokens stored before this change are plaintext. They keep
working: a plaintext value is used as it is and rewritten encrypted on its
first use, and once per backend start a background pass encrypts every
remaining plaintext row (it does not delay the start, logs only a count and
is safe to run again or on two instances at once). Rolling back to a build
without the encryption makes encrypted rows unusable for that build, so
users reconnect GitHub after such a rollback.

**Rotation and loss of the key.** There is no re-encryption tool. When the
key in effect changes, every stored token becomes unreadable: the backend
ignores those tokens (a delegated call of that user is refused,
repo sync asks the user to connect), logs
nothing about the values, and reports GitHub as not connected for them
(the Settings page and the projects page offer "Connect GitHub", the health
check answers `not_connected`); each user connects GitHub again there (new
tokens are encrypted under the new key). That includes the case where no `GITHUB_TOKEN_ENCRYPTION_KEY` is set
and you rotate `SESSION_SECRET`: the key then changes with it. To make
later `SESSION_SECRET` rotations harmless, set `GITHUB_TOKEN_ENCRYPTION_KEY`
to the value `SESSION_SECRET` has now: the derived key is the same, so no
stored token becomes unreadable, and the secret can be rotated afterwards
without disconnecting anyone. Setting it to any other value changes the key
in effect like a rotation does. The "set it to the current `SESSION_SECRET`
value" step gives an unchanged key only while `SESSION_SECRET` has no
leading or trailing whitespace. A database restore needs the same key as the
instance that wrote the dump. If the key may have leaked, change both
`GITHUB_TOKEN_ENCRYPTION_KEY` and `SESSION_SECRET`: the stored tokens become
unreadable and users reconnect GitHub (revoke the old tokens on GitHub too if
the database content may have leaked as well).

## Closing registration

By default anyone who can reach the instance can create an account:
`POST /api/auth/register` (the "Create one" link on the sign-in page), the
first GitHub sign-in and the first SSO login through a connection with
`autoProvision` on each create a user when none exists. A self-hosted instance
that should only serve people it already knows turns this off with
`ALLOW_REGISTRATION=false`.

**Values.** Unset or empty means open, the behaviour of every earlier
version, so an existing instance changes only when you set the variable.
`true` and `false` are read in any letter case (`FALSE` works); any other
value (`no`, `0`, `off`) makes the backend refuse to start with a message that
names the variable, so a typo cannot leave an instance open that you meant to
close. `docker-compose.prod.yml` forwards the variable with an empty default.

**First account.** A closed instance cannot create the account that
would let you in, so start open:

1. Deploy without the variable (or with `ALLOW_REGISTRATION=true`).
2. Create the first account, either on the sign-in page or by signing in with
   GitHub, and create your team.
3. Set `ALLOW_REGISTRATION=false` in `.env` and recreate the backend
   (`docker compose -f docker-compose.prod.yml up -d backend`). The variable
   is read at start, so it takes effect with the restart.
4. Check the result: `GET /api/auth/registration` must answer
   `{"open":false}`. A misspelled variable name is not an error, it is simply
   ignored and the instance stays open, so look at that answer once.

While registration was open, anyone who could reach the instance may have
created an account. No page lists all users, so look at the table once after
closing:

```bash
docker compose -f docker-compose.prod.yml exec db \
  psql -U agent_tasks -d agent_tasks \
  -c 'SELECT login, email, "createdAt" FROM users ORDER BY "createdAt";'
```

To admit a new person later, reopen briefly: remove the variable (or set it
to `true`), recreate the backend as in step 3 (`docker compose restart` keeps
the old value), let them register or sign in with GitHub or SSO, then close it again
the same way. This applies to every new member of a team that uses SSO too.
Adding a person to the team does not need it once they have an account.

**What closed means.**

- `POST /api/auth/register` answers `403 registration_closed` for every
  request, before it reads the body, looks the e-mail up or hashes the
  password, so a known and an unknown address get the same answer.
- A GitHub sign-in of a person who has no user yet ends on the error page
  (`/auth/error?reason=registration_closed`) and creates nothing.
- A first SSO login that would create a user ends on the same error page and
  creates nothing, see below.
- People who already have an account sign in as before on every path.
  "Connect GitHub" in the settings is unchanged. A GitHub sign-in never links
  to an account by e-mail, on a closed instance or an open one: a GitHub login
  with no user of its own whose e-mail an account holds ends on
  `/auth/error?reason=github_not_linked`, and nothing is created or changed.
  "Connect GitHub" in the settings with a GitHub account that another user here
  already holds ends on `/auth/error?reason=github_linked_elsewhere` and stores
  nothing.
- The sign-in page asks `GET /api/auth/registration` (public; the answer is
  `{ "open": true|false }` and nothing else) and hides "No account yet? Create
  one" when it says closed. If that request fails, the page behaves as on an
  open instance; the backend refuses regardless.

**SSO on a closed instance.** A login through a team's SSO connection
(`docs/enterprise-sso.md`) that would create a user ends on
`/auth/error?reason=registration_closed` and writes nothing: no user, no
identity, no team membership, no session. That is the case with the
connection's `autoProvision` on; with it off such a login ends on
`not_provisioned`, as on an open instance. Existing users keep signing in through SSO, including a
first SSO login of a team member who is matched by a verified e-mail on a
claimed domain, and the refusals `not_provisioned` and
`sso_identity_conflict` are unchanged. `SSO_ENCRYPTION_KEY` needs no change.

## Outbound traffic: build time, not start time

The `migrate` image downloads the Prisma engines (schema engine and query
engine) while it is built, so building it needs outbound HTTPS to the Prisma
CDN (`binaries.prisma.sh`). Starting it does not: `prisma db push` finds the
engines in the image, so a CDN outage or a host without outbound traffic no
longer fails `migrate` at deploy time, and a rollback to an already built
image works offline, provided that image was built with the engines baked in
(an image built before that change still downloads them at start). A
host that builds on the deploy machine still needs that egress for the build
step.

## Moving an existing install to the non-root images

The `backend`, `frontend` and `migrate` images run as the unprivileged `node`
user (uid 1000), not as root. A new install needs nothing: Docker gives an
empty uploads volume the ownership of `/app/uploads` in the image. An
existing install keeps the volume it has, whose files and top directory are
owned by root, so the backend can still read every stored attachment but
cannot save a new upload until the volume is handed to uid 1000. It cannot
delete either: the backend ignores unlink errors, so deleting an attachment,
task or project before the chown succeeds in the database and leaves the files
behind as orphans. Do this once, before the first deploy of the non-root
images. Take the uploads backup first (`docs/ops-backups.md`, "Uploads
volume"), resolve `UPLOADS_VOL` the same way, then:

```bash
docker run --rm -v "$UPLOADS_VOL":/v alpine chown -R 1000:1000 /v
```

Rolling back to an older (root) image keeps working: root can read and write
files owned by uid 1000. After a restore from a backup that predates the
non-root images, run the same command again (`docs/ops-backups.md`, "Restoring").

## Backups

Nothing backs the stack up until you schedule it. `scripts/backup.sh`
writes a database dump and an uploads archive as a pair into `BACKUP_DIR`
(default `/root/agent-tasks-backups`, refused inside the checkout), and
`scripts/backup.sh --check` verifies the newest pair. As a crontab of root,
with the deployment directory in place of `/path/to/agent-tasks`:

```cron
15 3 * * * /path/to/agent-tasks/scripts/backup.sh >> /var/log/agent-tasks-backup.log 2>&1
15 9 * * * /path/to/agent-tasks/scripts/backup.sh --check >/dev/null
```

Exit codes: `0` success, `1` the backup failed, `2` usage or setup error,
`4` (`--check` only) no complete and recent enough pair. Before a dump the
script also checks the file system of `BACKUP_DIR`: it refuses (exit `1`)
when less is available than the larger of `BACKUP_MIN_FREE_MB` (default
1024 MB) and twice the newest complete pair, and a failed run removes no
old pair, so when that happens free space on that file system first (see
`docs/ops-backups.md`, "Disk hygiene") and run it again; when only the
newest complete pair is left and twice it no longer fits, the "Free space"
bullet of that document says what else helps. Retention removes a pair once it
is older than `KEEP_DAYS` (default 14 days), and it knows nothing about your
off-host copies: as long as no confirmation was ever made, an old pair is
deleted by age even when the copy job is broken. A copy job that creates the plain file
`offhost-YYYY-MM-DD` in `BACKUP_DIR` after a verified copy changes that: from
the first such file on, a date older than `KEEP_DAYS` is removed only when that
file names it, the script says on stderr which dates it kept and why, and a new
dump removes the confirmation of its own date first. The check covers
this host only: copying the pairs off the host, together with the `.env`,
stays a separate step. Details, settings and restore:
[docs/ops-backups.md](ops-backups.md#the-backup-script).

## Related

- `docs/ops-backups.md`: backups, restore, the destructive-schema
  procedure, disk hygiene.
- `docs/okf/deploy.md`: prod runtime reference, image pinning, deploy
  runbook.
- `docs/grounding-migration.md`: the optional runtime database role and
  its grants.
