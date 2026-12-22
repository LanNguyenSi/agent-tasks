#!/usr/bin/env bash
# backend-docker-smoke.sh
#
# CI/local smoke test for the backend production images: the `prod` stage of
# backend/Dockerfile and Dockerfile.migrate. Sibling of
# tools/frontend-docker-smoke.sh and guards the same failure class (the
# 2026-08-17 prod outage): an image that builds fine but crash-loops, or
# serves nothing, once it starts. `docker build` succeeding never catches
# that; only running the containers and asking them for a response does.
#
# What it does, using docker-compose.prod.yml itself (so the migrate and
# backend services are exercised exactly as declared for prod):
#   1. builds the `migrate` and `backend` services (backend --target prod);
#   2. starts `db` and the one-shot `migrate` and waits, bounded, for migrate
#      to exit 0 (a failing schema push or SQL file fails the smoke run), then
#      asserts the migrate image starts as a non-root uid (`id -u` run in that
#      image; the exit 0 above was reached under that user), then runs the
#      migrate image's own CMD once more in a Docker network with no outbound
#      route (`docker network create --internal`) against a throwaway
#      Postgres, and asserts it exits 0: the Prisma engines must be in the
#      image, so a fall back to the start-time download from the Prisma CDN
#      fails here;
#   3. starts `backend` and polls GET /api/health from inside the container
#      (the route runs only `SELECT 1`, so 200 + database ok proves the
#      compiled dist boots and the Prisma client and query engine load and
#      reach the database; the schema is covered by the migrate exit-0 gate
#      in step 2, not by this route), then asserts the compose-declared
#      healthcheck reaches `healthy`, that the evidence-ledger can open a
#      database inside the container (the better-sqlite3 native binding is
#      present; the health route never touches it), that the backend process
#      is not root (`id -u` in the container is not 0) and can create and
#      remove a file in /app/uploads as that user (the volume is fresh, so
#      this checks the ownership the image gives a new volume), that no layer
#      of the backend image holds an npm cache under /root/.npm (read from
#      `docker save`; needs python3), and that the backend never restarted;
#   4. always tears the project, its volumes and its images down.
# On any failure it dumps the logs of the service that failed and exits 1.
#
# tools/compose.smoke-override.yml detaches the backend from the shared
# external `traefik` network and disables its Traefik labels, so a smoke run
# on a host that also runs the real proxy can never join the live route; the
# script verifies that on the live container instead of trusting the override.
# Compose runs with `--env-file /dev/null`, so a local run never reads the
# checkout's `.env`; only the dummy values exported below reach interpolation.
# Healthcheck parameters are NOT re-encoded here: they come only from
# docker-compose.prod.yml (the override must never carry a healthcheck).
#
# Falsifiability: a bad CMD in the backend prod stage (for example
# `CMD ["node", "dist/does-not-exist.js"]`) or a missing runtime COPY MUST
# turn this script red via the container-exit gate or the health-poll
# timeout; a failing migrate CMD MUST turn it red via the migrate gate;
# a migrate image that goes back to downloading the Prisma engines when it
# starts MUST turn it red at the offline step (an image that lacks them
# altogether already fails the online migrate gate, the engines directory
# being unwritable for the non-root user); removing `USER node` from the backend prod stage (or from
# Dockerfile.migrate),
# or writing the migrate user as `USER 0000`, MUST turn it red at the non-root
# steps; a backend prod stage that leaves npm's download cache in any layer,
# also one a later RUN deletes it from, MUST turn it red at the npm-cache step,
# and so must an image archive that cannot be read or names no layers.
#
# Usage: tools/backend-docker-smoke.sh
# Env overrides (all optional): SMOKE_PROJECT_PREFIX, MIGRATE_TIMEOUT_SECS,
# READY_TIMEOUT_SECS, HEALTH_TIMEOUT_SECS, POLL_INTERVAL_SECS,
# SMOKE_BUILD_PLATFORM (for example linux/amd64: builds the migrate and backend
# images for that platform only; unset, they build for the host platform. The
# Prisma client is generated for debian-openssl-3.0.x (x64) and
# linux-arm64-openssl-3.0.x (arm64), so the images boot natively on both).

set -euo pipefail

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "${SCRIPT_DIR}/.." && pwd)

MIGRATE_TIMEOUT_SECS=${MIGRATE_TIMEOUT_SECS:-120}
READY_TIMEOUT_SECS=${READY_TIMEOUT_SECS:-60}
# Same worst-case bound as the frontend smoke: the shared healthcheck shape
# (interval 5s, timeout 5s, retries 3, start_period 20s on the backend)
# settles within this window.
HEALTH_TIMEOUT_SECS=${HEALTH_TIMEOUT_SECS:-60}
POLL_INTERVAL_SECS=${POLL_INTERVAL_SECS:-1}

COMPOSE_FILE="${REPO_ROOT}/docker-compose.prod.yml"
COMPOSE_OVERRIDE_FILE="${REPO_ROOT}/tools/compose.smoke-override.yml"
COMPOSE_PROJECT="${SMOKE_PROJECT_PREFIX:-agent-tasks-backend-smoke}-$$"

# Only used to verify, on the live container, that the override detached the
# backend from the shared proxy network. The merged smoke config no longer
# references that external network, so this script neither creates nor
# removes it.
TRAEFIK_NETWORK="traefik"

if docker compose version >/dev/null 2>&1; then
  COMPOSE_USE_PLUGIN=1
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_USE_PLUGIN=0
else
  echo "FAIL: no Docker Compose CLI found (need the 'docker compose' plugin or standalone 'docker-compose')" >&2
  exit 1
fi

compose_cmd() {
  if [ "${COMPOSE_USE_PLUGIN}" = "1" ]; then
    docker compose --env-file /dev/null -f "${COMPOSE_FILE}" -f "${COMPOSE_OVERRIDE_FILE}" -p "${COMPOSE_PROJECT}" "$@"
  else
    docker-compose --env-file /dev/null -f "${COMPOSE_FILE}" -f "${COMPOSE_OVERRIDE_FILE}" -p "${COMPOSE_PROJECT}" "$@"
  fi
}

# Dummy values so Compose can interpolate docker-compose.prod.yml. None of
# them reach a real service. SESSION_SECRET must be at least 32 characters:
# the backend validates its config at boot and exits otherwise.
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-smoke-dummy}"
export GITHUB_CLIENT_ID="${GITHUB_CLIENT_ID:-smoke-dummy}"
export GITHUB_CLIENT_SECRET="${GITHUB_CLIENT_SECRET:-smoke-dummy}"
export SESSION_SECRET="${SESSION_SECRET:-smoke-dummy-session-secret-0123456789abcdef}"

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "--- cleanup: compose down (project ${COMPOSE_PROJECT}) ---"
  compose_cmd down -v --remove-orphans >/dev/null 2>&1 || true
  docker rm -fv "${COMPOSE_PROJECT}-offline-migrate" "${COMPOSE_PROJECT}-offline-db" >/dev/null 2>&1 || true
  docker network rm "${COMPOSE_PROJECT}-offline" >/dev/null 2>&1 || true
  docker rmi -f "${COMPOSE_PROJECT}-backend:latest" "${COMPOSE_PROJECT}-migrate:latest" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# is_root_uid <value>: succeeds when an `id -u` output is root or not a plain
# number (read as root, so an unexpected output fails the check rather than
# passing it): any all-zero number (`0`, `00`, `0000`) counts as root.
is_root_uid() {
  case "$1" in
    '' | *[!0-9]*) return 0 ;;
  esac
  [ "$((10#$1))" -eq 0 ]
}

# fail <message> <service>...: print the message, then the logs of each named
# service (and, for the last, its Health JSON when a container exists).
fail() {
  local message=$1
  shift
  echo "FAIL: ${message}" >&2
  local svc cid
  for svc in "$@"; do
    echo "--- compose logs ${svc} (project ${COMPOSE_PROJECT}) ---" >&2
    compose_cmd logs --no-color "${svc}" >&2 || true
    cid=$(compose_cmd ps -a -q "${svc}" 2>/dev/null) || cid=""
    if [ -n "${cid}" ]; then
      echo "--- docker inspect State (${svc}) ---" >&2
      docker inspect -f '{{json .State}}' "${cid}" >&2 || true
    fi
  done
  exit 1
}

echo "--- build: migrate (Dockerfile.migrate) and backend (backend/Dockerfile, target prod) ---"
build_start=$(date +%s)
if ! DOCKER_DEFAULT_PLATFORM="${SMOKE_BUILD_PLATFORM:-${DOCKER_DEFAULT_PLATFORM:-}}" compose_cmd build migrate backend; then
  echo "FAIL: image build failed" >&2
  exit 1
fi
echo "build wall time: $(($(date +%s) - build_start))s"

echo "--- migrate: start db + migrate (timeout ${MIGRATE_TIMEOUT_SECS}s) ---"
if ! compose_cmd up -d --no-build migrate; then
  fail "compose up failed for db/migrate" migrate db
fi
migrate_start=$(date +%s)
while :; do
  migrate_cid=$(compose_cmd ps -a -q migrate) || migrate_cid=""
  migrate_state=""
  if [ -n "${migrate_cid}" ]; then
    migrate_state=$(docker inspect -f '{{.State.Status}}' "${migrate_cid}" 2>/dev/null) || migrate_state=""
  fi
  if [ "${migrate_state}" = "exited" ]; then
    migrate_code=$(docker inspect -f '{{.State.ExitCode}}' "${migrate_cid}")
    if [ "${migrate_code}" != "0" ]; then
      fail "migrate exited with code ${migrate_code}" migrate db
    fi
    break
  fi
  elapsed=$(($(date +%s) - migrate_start))
  if [ "${elapsed}" -ge "${MIGRATE_TIMEOUT_SECS}" ]; then
    fail "migrate did not finish within ${elapsed}s (state: ${migrate_state:-unknown})" migrate db
  fi
  sleep "${POLL_INTERVAL_SECS}"
done
echo "migrate completed (exit 0) after $(($(date +%s) - migrate_start))s"

# The one-shot ran as whatever user its image sets. An image with no USER runs
# as root; exit 0 above says the push works for the configured user, not that
# the user is unprivileged. Ask the image which uid it starts as, rather than
# comparing the Config.User string: `+0`, `0000` and `0000:0` all name root.
migrate_image=$(docker inspect -f '{{.Image}}' "${migrate_cid}" 2>/dev/null) || migrate_image=""
if [ -z "${migrate_image}" ]; then
  fail "could not resolve the image of the migrate container" migrate db
fi
# The compared value is stdout only: `id -u` prints the uid there, while
# anything Docker itself writes to stderr (a daemon warning, an error) must
# not become part of it. On a failing run that stderr still reaches the
# output of the smoke run, since the command inherits the script's stderr.
if ! migrate_uid=$(docker run --rm --entrypoint id "${migrate_image}" -u); then
  echo "${migrate_uid}" >&2
  fail "could not read the uid of the migrate image (docker run --entrypoint id <image> -u)" migrate db
fi
# stdout said success but carried no usable uid: is_root_uid reads anything but
# a plain positive number as root, so an empty or unreadable value fails here.
if is_root_uid "${migrate_uid}"; then
  fail "the migrate image runs as uid '${migrate_uid}' (root or unreadable); Dockerfile.migrate needs a USER instruction naming an unprivileged account" migrate db
fi
echo "migrate image runs as uid ${migrate_uid} (not root)"

# Egress is for the build, not for the start: the engines are baked into the
# image. Run its own CMD where nothing can leave the host: an --internal
# network holding only a throwaway Postgres (the image compose runs as `db`).
# A migrate image that downloads the engines when it starts (the state before
# they were baked in) cannot reach the Prisma CDN here, so the run fails. The
# probe first proves the network really has no way out: it must run and report
# that its fetch was rejected, any other result fails the run, so the check
# cannot pass for a reason other than the baked engines.
echo "--- migrate-offline: full CMD on a network without internet (timeout ${MIGRATE_TIMEOUT_SECS}s) ---"
offline_start=$(date +%s)
offline_net="${COMPOSE_PROJECT}-offline"
offline_db="${COMPOSE_PROJECT}-offline-db"
offline_mig="${COMPOSE_PROJECT}-offline-migrate"
db_cid=$(compose_cmd ps -q db) || db_cid=""
db_image=""
if [ -n "${db_cid}" ]; then
  db_image=$(docker inspect -f '{{.Image}}' "${db_cid}" 2>/dev/null) || db_image=""
fi
if [ -z "${db_image}" ]; then
  fail "could not resolve the image of the db container for the offline migrate run" migrate db
fi
if ! docker network create --internal "${offline_net}" >/dev/null; then
  fail "could not create the internal network for the offline migrate run" migrate
fi
if ! docker run -d --name "${offline_db}" --network "${offline_net}" \
  -e POSTGRES_USER=agent_tasks -e POSTGRES_PASSWORD="${POSTGRES_PASSWORD}" -e POSTGRES_DB=agent_tasks \
  "${db_image}" >/dev/null; then
  fail "could not start the throwaway Postgres for the offline migrate run" migrate
fi
until docker exec "${offline_db}" pg_isready -h 127.0.0.1 -U agent_tasks -d agent_tasks >/dev/null 2>&1; do
  if [ "$(docker inspect -f '{{.State.Running}}' "${offline_db}" 2>/dev/null)" != "true" ]; then
    docker logs "${offline_db}" >&2 || true
    fail "the throwaway Postgres for the offline migrate run exited before it became ready" migrate
  fi
  if [ "$(($(date +%s) - offline_start))" -ge "${MIGRATE_TIMEOUT_SECS}" ]; then
    fail "the throwaway Postgres for the offline migrate run did not become ready" migrate
  fi
  sleep "${POLL_INTERVAL_SECS}"
done
probe_js="fetch('https://binaries.prisma.sh/', { signal: AbortSignal.timeout(8000) }).then(() => console.log('PROBE_REACHED'), (e) => console.log(e && e.name === 'TimeoutError' ? 'PROBE_TIMEOUT' : 'PROBE_REJECTED'))"
# Same split as the uid check above: the probe's verdict is its stdout, and
# anything Docker or Node writes to stderr (a warning) reaches the output of
# the smoke run but must not be compared here.
if ! probe_out=$(docker run --rm --network "${offline_net}" --entrypoint node "${migrate_image}" -e "${probe_js}"); then
  echo "${probe_out}" >&2
  fail "the egress probe container did not run, so the offline network is unproven" migrate
fi
if [ "${probe_out}" != "PROBE_REJECTED" ]; then
  echo "${probe_out}" >&2
  fail "the offline network is not proven to be cut off (probe said '${probe_out}'), so the offline migrate run would prove nothing" migrate
fi
if ! docker run -d --name "${offline_mig}" --network "${offline_net}" \
  -e "DATABASE_URL=postgresql://agent_tasks:${POSTGRES_PASSWORD}@${offline_db}:5432/agent_tasks" \
  "${migrate_image}" >/dev/null; then
  fail "could not start the migrate image for the offline run" migrate
fi
while :; do
  offline_state=$(docker inspect -f '{{.State.Status}}' "${offline_mig}" 2>/dev/null) || offline_state=""
  if [ "${offline_state}" = "exited" ]; then
    break
  fi
  if [ "$(($(date +%s) - offline_start))" -ge "${MIGRATE_TIMEOUT_SECS}" ]; then
    docker logs "${offline_mig}" >&2 || true
    fail "offline migrate did not finish within ${MIGRATE_TIMEOUT_SECS}s (state: ${offline_state:-unknown})" migrate
  fi
  sleep "${POLL_INTERVAL_SECS}"
done
offline_code=$(docker inspect -f '{{.State.ExitCode}}' "${offline_mig}")
if [ "${offline_code}" != "0" ]; then
  docker logs "${offline_mig}" >&2 || true
  fail "migrate exited with code ${offline_code} on a network without internet (does prisma db push download the Prisma engines at start instead of finding them in the image?)" migrate
fi
echo "migrate completed offline (exit 0) after $(($(date +%s) - offline_start))s"

echo "--- backend: start (project ${COMPOSE_PROJECT}) ---"
if ! compose_cmd up -d --no-build --no-deps backend; then
  fail "compose up failed for backend" backend
fi
backend_cid=$(compose_cmd ps -a -q backend) || backend_cid=""
if [ -z "${backend_cid}" ]; then
  fail "could not resolve the compose-managed backend container id" backend
fi

# Assert the override detached the backend from the shared proxy. An unknown
# YAML tag on an old Compose is accepted silently, so check the live container.
on_traefik=$(docker inspect -f '{{range $name, $v := .NetworkSettings.Networks}}{{$name}} {{end}}' "${backend_cid}" 2>/dev/null | grep -c "\b${TRAEFIK_NETWORK}\b") || on_traefik=0
traefik_enable=$(docker inspect -f '{{index .Config.Labels "traefik.enable"}}' "${backend_cid}" 2>/dev/null) || traefik_enable=""
if [ "${on_traefik}" != "0" ] || [ "${traefik_enable}" != "false" ]; then
  fail "smoke override did not apply: backend on '${TRAEFIK_NETWORK}' network=${on_traefik}, traefik.enable='${traefik_enable}' (expected detached + 'false'; Compose older than 2.24.4?)" backend
fi

has_healthcheck=$(docker inspect -f '{{if .Config.Healthcheck}}{{if ne (index .Config.Healthcheck.Test 0) "NONE"}}yes{{end}}{{end}}' "${backend_cid}" 2>/dev/null) || has_healthcheck=""
if [ -z "${has_healthcheck}" ]; then
  fail "backend has no enabled healthcheck: docker-compose.prod.yml's services.backend.healthcheck is missing, disabled, or was not applied" backend
fi

echo "--- ready-poll: GET /api/health inside the container (timeout ${READY_TIMEOUT_SECS}s) ---"
poll_start=$(date +%s)
body=""
while :; do
  # restart: unless-stopped keeps a crashing container "running" between
  # restarts, so a restart count above zero is the crash-loop signal.
  running=$(docker inspect -f '{{.State.Running}}' "${backend_cid}" 2>/dev/null) || running=false
  restarts=$(docker inspect -f '{{.RestartCount}}' "${backend_cid}" 2>/dev/null) || restarts=0
  if [ "${running}" != "true" ] || [ "${restarts}" != "0" ]; then
    fail "backend container exited or crash-looped during the ready-poll (State.Running=${running}, RestartCount=${restarts})" backend
  fi
  # node:22-slim ships no curl/wget; node's global fetch is the probe. Prints
  # "<status> <body>" and exits 0 only on HTTP 200.
  if body=$(docker exec "${backend_cid}" node -e "fetch('http://127.0.0.1:3001/api/health', { signal: AbortSignal.timeout(5000) }).then(async (r) => { console.log(r.status + ' ' + (await r.text())); process.exit(r.status === 200 ? 0 : 1) }).catch(() => process.exit(1))" 2>/dev/null); then
    break
  fi
  elapsed=$(($(date +%s) - poll_start))
  if [ "${elapsed}" -ge "${READY_TIMEOUT_SECS}" ]; then
    fail "ready-poll timed out after ${elapsed}s (GET /api/health never returned HTTP 200)" backend db
  fi
  sleep "${POLL_INTERVAL_SECS}"
done
echo "ready after $(($(date +%s) - poll_start))s: ${body}"

case "${body}" in
  *'"status":"ok"'*'"database":{"status":"ok"'*) ;;
  *) fail "GET /api/health returned 200 but not a database-backed ok body: ${body}" backend db ;;
esac

echo "--- health-assert: poll docker inspect State.Health.Status (timeout ${HEALTH_TIMEOUT_SECS}s) ---"
health_start=$(date +%s)
while :; do
  health_status=$(docker inspect -f '{{.State.Health.Status}}' "${backend_cid}" 2>/dev/null) || health_status=unknown
  if [ "${health_status}" = "healthy" ]; then
    break
  fi
  if [ "${health_status}" = "unhealthy" ]; then
    fail "backend reported unhealthy (the healthcheck declared in docker-compose.prod.yml's services.backend.healthcheck failed)" backend db
  fi
  elapsed=$(($(date +%s) - health_start))
  if [ "${elapsed}" -ge "${HEALTH_TIMEOUT_SECS}" ]; then
    fail "health-poll timed out after ${elapsed}s (last docker-reported status: ${health_status})" backend db
  fi
  sleep "${POLL_INTERVAL_SECS}"
done
echo "backend reported healthy after $(($(date +%s) - health_start))s"

# The prod stage installs without install scripts, so better-sqlite3 (reached
# through @lannguyensi/evidence-ledger) gets its native binding from a targeted
# rebuild in backend/Dockerfile. The addon loads lazily when a database is
# opened, so the health route above passes without it and every ledger read
# would degrade to zero entries at runtime. Open an in-memory database inside
# the running container to prove the binding loads.
echo "--- ledger-load: open an evidence-ledger database inside the container ---"
if ! ledger_out=$(docker exec "${backend_cid}" sh -c 'cd /app/backend && node -e "const el=require(\"@lannguyensi/evidence-ledger\"); el.getDb(\":memory:\"); console.log(\"evidence-ledger ok\")"' 2>&1); then
  echo "${ledger_out}" >&2
  fail "evidence-ledger could not open a database in the backend prod image (is the better-sqlite3 native binding missing?)" backend
fi
echo "${ledger_out}"

# The prod stage ends in `USER node`. Check the running process, not the
# Dockerfile text: id -u is the uid the container actually runs as. Then prove
# the uploads directory is writable by that uid: the compose volume is created
# fresh for this project, so the check covers what the image gives a new
# volume (an existing volume keeps its owner; docs/ops-backups.md and the
# CHANGELOG describe the one-off chown for that case).
echo "--- non-root: uid of the backend process and /app/uploads write ---"
# stdout only, as for the migrate uid above.
if ! backend_uid=$(docker exec "${backend_cid}" id -u); then
  echo "${backend_uid}" >&2
  fail "could not read the uid of the backend container (docker exec id -u)" backend
fi
if is_root_uid "${backend_uid}"; then
  fail "the backend container runs as uid ${backend_uid} (root); backend/Dockerfile's prod stage needs USER node" backend
fi
if ! upload_out=$(docker exec "${backend_cid}" sh -c 'f=/app/uploads/.smoke-write-check; : > "$f" && rm -f "$f"' 2>&1); then
  echo "${upload_out}" >&2
  fail "uid ${backend_uid} cannot create and remove a file in /app/uploads (the uploads directory is not owned by that user)" backend
fi
echo "backend runs as uid ${backend_uid} (not root); created and removed a file in /app/uploads"

# The prod stage removes npm's download cache in the RUN steps that write it.
# A later RUN that deletes it only hides it: the files stay in the lower layer
# and ship. So read every layer of the image the backend runs, streamed from
# `docker save` (nothing is written to disk). Exit 3 means a layer holds the
# cache; any other non-zero status means the layers were not read, which fails
# too.
echo "--- npm-cache: no layer of the backend image holds /root/.npm ---"
backend_image=$(docker inspect -f '{{.Image}}' "${backend_cid}" 2>/dev/null) || backend_image=""
if [ -z "${backend_image}" ]; then
  fail "could not resolve the image of the backend container" backend
fi
npm_layer_scan='
import json, sys, tarfile

entries, manifest = {}, []
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    for member in archive:
        if not member.isfile():
            continue
        data = archive.extractfile(member)
        if member.name == "manifest.json":
            manifest = json.load(data)
            continue
        # The layers are tar files, possibly compressed; the other blobs are
        # not. Which ones are layers is known from manifest.json only.
        try:
            with tarfile.open(fileobj=data, mode="r|*") as layer:
                entries[member.name] = sum(1 for e in layer if (e.name.removeprefix("./") + "/").startswith("root/.npm/"))
        except tarfile.ReadError:
            pass
# docker save must be able to write all of its output.
while sys.stdin.buffer.read(1 << 20):
    pass
layers = [name for image in manifest for name in image["Layers"]]
if not layers:
    sys.exit("the image archive names no layers")
unread = [name for name in layers if name not in entries]
if unread:
    sys.exit("layers not readable as tar: " + " ".join(unread))
hits = [(number, entries[name]) for number, name in enumerate(layers, 1) if entries[name]]
for number, count in hits:
    print("layer %d of %d: %d entries under root/.npm" % (number, len(layers), count))
sys.exit(3 if hits else 0)
'
npm_scan_status=0
npm_report=$(docker save "${backend_image}" | python3 -I -c "${npm_layer_scan}") || npm_scan_status=$?
if [ "${npm_scan_status}" = "3" ]; then
  fail "the backend image holds an npm cache under /root/.npm (${npm_report//$'\n'/; }); the RUN of backend/Dockerfile's prod stage that writes it must remove it" backend
fi
if [ "${npm_scan_status}" != "0" ]; then
  fail "could not read the layers of the backend image to look for /root/.npm (status ${npm_scan_status})" backend
fi
echo "backend image holds no /root/.npm in any layer"

# A restart loop can still show "healthy" between restarts; re-read the count.
final_restarts=$(docker inspect -f '{{.RestartCount}}' "${backend_cid}" 2>/dev/null) || final_restarts=unknown
if [ "${final_restarts}" != "0" ]; then
  fail "backend restarted after the ready-poll (RestartCount=${final_restarts})" backend db
fi

echo "PASS: migrate image completes and the backend prod image serves GET /api/health (database ok) and reaches healthy, both as a non-root user, the backend image carries no npm cache, and migrate runs with no internet"
