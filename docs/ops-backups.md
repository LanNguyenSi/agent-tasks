# Backups and restore (production)

Production state lives in exactly two places, and both need to be backed
up:

- **The database**: everything Prisma stores (users, teams, agents and
  tokens, tasks, comments, signals, audits, attachment metadata), in the
  PostgreSQL 16 container of the `db` service (`docker-compose.prod.yml`).
- **The uploads volume**: the bytes of human-uploaded attachments, on the
  `agent_tasks_uploads` named volume mounted at `/app/uploads` in the
  backend container. The database stores only metadata and a `/uploads/...`
  reference per file (`docs/attachments.md`), so a backup is only
  consistent when the dump and the volume are taken close together.

A third thing is not production state but a restore on a new host needs it:
**the deployment `.env`**. The dump holds data encrypted with keys from it,
so keep a copy of it off the host as well
([step 3 of Backing up](#3-copy-both-off-the-host)).

**The repo ships [`scripts/backup.sh`](#the-backup-script)**, which writes
both as a pair and checks the newest one. It ships no scheduled job and no
off-host copy: installing the cron job and copying the pairs off the host
are the operator's responsibility. Retention removes pairs by age alone: it
knows about your copies only once the copy job confirms them, and from the
first confirmation on it removes no date whose copy is not confirmed
([the Off-host confirmations bullet](#the-backup-script)).

All commands below run from the deployment directory on the production
host, where `docker-compose.prod.yml` and its `.env` live.

## The backup script

`scripts/backup.sh` writes `db-YYYY-MM-DD.sql` (the database dump) and
`uploads-YYYY-MM-DD.tgz` (the uploads archive) into `BACKUP_DIR`;
`scripts/backup.sh --check` verifies the newest pair. It finds the compose
file from its own path, so it can be started from any directory.

- **What it needs**: the `db` service running, and a backend container,
  running or stopped. The uploads volume is the one that container mounts at
  `/app/uploads`. It is read by a throwaway container started from the
  backend container's own image, which is already on the host (`--pull
  never`, no network, the volume mounted read-only), so a nightly run never
  depends on pulling an image.
- **Publishing**: both files get their final names only after both
  succeeded. The dump needs `pg_dump` to exit 0 and its completion marker as
  a whole line in the last 10 lines, the archive needs `tar` to exit 0 and
  `gzip -t` to accept it. An upload that arrives while `tar` reads the volume
  makes it exit 1 with a whole archive; that status is accepted when `gzip -t`
  passes, and the run logs that files changed. A failed run leaves the
  earlier pairs as they were, a failed second run of the same day included.
- **Same day**: a successful second run replaces that day's pair. Before
  taking another dump during an incident, copy the day's earlier pair
  elsewhere if you may need it.
- **Modes**: the files are 0600, and `BACKUP_DIR` is 0700 when the script
  creates it (an existing directory keeps its mode).
- **One run at a time**: `$BACKUP_DIR/.backup.lock` holds the unfinished
  files, and a second run refuses. A run killed hard (`kill -9`, power loss)
  leaves that directory behind, and the message names it. When no
  `backup.sh` is running, move any `previous-*` file in it back to
  `$BACKUP_DIR` under its name without `previous-`, then remove the
  directory. One exception: when it is the only `previous-*` file
  and `$BACKUP_DIR` already has the `db-*.sql` of that date, the killed run
  had published its new dump. Do not move the file back, that would pair files
  of two runs. Run the script again after removing the directory.
- **Free space**: a dump starts only when the file system of `BACKUP_DIR`
  has enough available space for it: the larger of `BACKUP_MIN_FREE_MB`
  (default 1024 MB, at least 0; 0 turns the floor off) and twice the size
  of the newest complete pair, the available space read from `df -Pk` for
  the resolved directory. The check runs after the lock is taken and
  before `pg_dump`. When it refuses, the run exits 1 like any failed run:
  it names the needed and the available size and the directory, writes
  nothing, reads nothing from the stack, releases the lock and removes no
  old pair. What to do when it refuses: free space as
  [Disk hygiene](#disk-hygiene) describes (verify the off-host copy, then
  delete old pairs), or set a lower `BACKUP_MIN_FREE_MB`; the first run
  into an empty directory only needs the floor. Neither of those helps when
  the newest complete pair is the only pair left and twice its size already
  exceeds the free space: the run cannot shrink that pair and removing it
  would leave no backup. Free other space on that file system or enlarge
  it, point `BACKUP_DIR` at a larger file system, or copy that newest pair
  off the host, verify the copy as [Copy both off the
  host](#3-copy-both-off-the-host) describes and only then delete it: the
  next run finds no pair and needs only the floor.
- **Retention**: after a successful run, the files of dates more than
  `KEEP_DAYS` days back are removed (a dump or an archive that is alone for
  its date too), except the newest complete pair. Files with other names are
  never touched. Retention trusts the clock of the host: a run with a clock
  far ahead removes every older pair. Retention itself knows nothing about
  off-host copies: as long as neither a confirmation file of the next bullet
  nor the record of them that the script writes itself
  (`.offhost-confirmed`) is in `BACKUP_DIR`, an old pair is deleted the moment
  it is older than `KEEP_DAYS`, whether or not a copy of it stands on another
  host.
- **Off-host confirmations**: to tell the script that the pair of a date has
  been copied, create the plain file `offhost-YYYY-MM-DD` in `BACKUP_DIR`
  after the copy is verified ([step 3](#3-copy-both-off-the-host) gives the
  command; the content of the file is not read). Create it only for the
  script's own `db-<date>.sql` and `uploads-<date>.tgz`, never for a copy of a
  `manual-` or `pre-change-` file. From the first such file on,
  retention removes a date older than `KEEP_DAYS` only when that file names
  it, says on stderr which dates it kept and why, and removes the file of a
  date once both files of its pair are gone. That confirmations are in use is remembered in
  `.offhost-confirmed`, a file the script writes itself and keeps after the
  last confirmation has gone with its pair, so the scheme cannot switch itself
  off again. To end it, stop the copy job from creating the files, then remove
  `.offhost-confirmed` and all `offhost-*` files in `BACKUP_DIR`: from the
  next run on every old pair is removed by age again, copied or not. If the
  script cannot write `.offhost-confirmed`, it still writes the new pair,
  removes no old pair and exits 1; a confirmation of the new date is then
  renamed to `offhost-0000-00-00` instead of removed, so that the next run
  still knows that confirmations are in use. `--check` does not report this
  state, because the new pair is there: watch the exit code or the log of the
  backup run. A new dump removes the confirmation of its own date before the
  new pair is in place, so a pair is never confirmed for a copy of files it no
  longer holds; the copy job creates the file again once it has verified the
  new copy. Only that exact name as a plain file confirms anything: a name
  that only resembles it (`offhost-2001-1-1`, `offhost-2001-01-01.sql`, a
  hidden or prefixed spelling), and such a name when it is a directory or a
  symbolic link, has no effect, and the files of that date are removed as if
  it were not there. The rule is the same for an incomplete pair or a half
  that stands alone: it stays until its date is confirmed or you remove it
  yourself. The cost of a copy job that stops working is therefore growth and
  not loss: the pairs it no longer confirms stay on the host, and the free
  space check above refuses new dumps once the disk runs out of the room they
  take, and no new backup is written until you make room ([Disk
  hygiene](#disk-hygiene)).

| Variable | Default | Meaning |
|---|---|---|
| `BACKUP_DIR` | `/root/agent-tasks-backups` | target directory; refused inside the checkout, also through a symlink or `..` |
| `KEEP_DAYS` | `14` | retention in days, at least 1 |
| `BACKUP_MIN_FREE_MB` | `1024` | a dump starts only when the file system of `BACKUP_DIR` has at least this many MB available, at least 0; 0 turns this floor off, not the demand for twice the newest complete pair |
| `BACKUP_MAX_AGE_HOURS` | `26` | `--check` only: maximum age of the newest pair |

An empty value means the default.

| Exit code | Backup run | `--check` |
|---|---|---|
| 0 | the pair is written | the newest pair is complete and recent enough |
| 1 | the backup failed, another run holds the lock, the file system has too little free space, an old pair or a confirmation file could not be removed, or the confirmation record could not be written (the new pair is written then, no old pair is removed) | not used |
| 2 | usage or setup error | usage or setup error |
| 4 | not used | no pair, or the newest one is incomplete, older than the limit or dated in the future |

`--check` writes nothing and needs no running stack. The newest pair is the
one with the latest date in its name, so a `db-<date>.sql` without its
archive counts as an incomplete pair (the files of a run by hand have other
names and are not looked at). Its age is the file time of the older of its
two files. The date in the name has to fit as well: a pair dated more than
the limit plus one day back is too old, whatever its file times say, so copy
a pair back with `scp -p`. A date in the name more than one day after today,
or a file time more than 24 hours ahead, fails the check. It covers **this
host only**: a pair that passes has not been copied anywhere, and the off-host copy stays a separate step
([step 3](#3-copy-both-off-the-host)).

## Schedule

The repo ships no scheduled job; this section is the recommendation. Run
[the backup script](#the-backup-script) once a day, and additionally before
every destructive schema change (that procedure, see
[Applying a destructive schema change](#applying-a-destructive-schema-change),
already requires a fresh dump as a prerequisite).

A daily cadence fixes the recovery point objective: a restore returns the
site to the last dump, so with a daily schedule **up to 24 hours of data
can be lost** (everything written since the previous dump). If that is too
much, schedule the pair more often than daily.

Host crontab of root on the deploy host, with the deployment directory in
place of `/path/to/agent-tasks`: the backup daily at 03:15, the check a few
hours later.

```cron
15 3 * * * /path/to/agent-tasks/scripts/backup.sh >> /var/log/agent-tasks-backup.log 2>&1
15 9 * * * /path/to/agent-tasks/scripts/backup.sh --check >/dev/null
```

The first line appends the result of every run to the log. The second prints
nothing when the pair is good and the reason on stderr otherwise, which cron
mails to root where mail is set up; where it is not, hook the exit code into
a monitor.

Keep the off-host copies of step 3 at least as long as the pairs on the
host; the off-host copy is the one that survives the loss of the host. A copy
job that stops working shows up differently depending on those
confirmations ([the Off-host confirmations bullet of the backup
script](#the-backup-script)): with them in use, the pairs that are no longer
confirmed stay, disk use grows, and the run finally refuses with the free
space check (exit 1, nothing written, in the log of the first cron line
above); without them the same broken job loses every pair that reaches
`KEEP_DAYS`, because nothing on the host says the copy exists.

Two checks cover two different questions:

- **Freshness and completeness on this host** (`scripts/backup.sh --check`):
  a complete and recent pair exists.
- **Restorability** (the [restore probe](#periodic-restore-probe)): the dump
  loads into a database. `--check` does not answer this.

## Backing up

[The backup script](#the-backup-script) does steps 0 to 2. They are written
out below for a run by hand. Step 3 is a separate step in both cases.

### 0. Choose the backup directory

Back up into a private directory outside the deploy checkout, never into
the checkout itself: an untracked file there makes relay's `git_clean`
preflight block the next deploy (see "Applying a destructive schema
change"). Pick any directory only you can read and set it in the shell
that runs the commands below (and the restore commands later); the restore
section reads the artifacts from the same paths:

```bash
BACKUP_DIR=/root/agent-tasks-backups   # the script's default; any private dir outside the checkout
install -d -m 700 "$BACKUP_DIR"
```

### 1. Database dump

`pg_dump` runs inside the `db` container and connects over the local
socket, so it needs no password. The role and database names are fixed in
the compose file (`agent_tasks` for both).

The shell redirect creates the output file before `pg_dump` has written
anything, so a failed or killed dump leaves a non-empty, truncated file
that looks like a backup. Therefore the dump is written under a
name that `*.sql` does not match and gets its final name only after two checks
passed: `pg_dump` exited 0, and the file ends with its completion marker
`-- PostgreSQL database dump complete`. The marker is not the very last
line (`pg_dump` 16 writes a `\unrestrict` line and blank lines after it),
so the check reads the last 10 lines. The block is a subshell: pasted into
an interactive shell, a failure ends the block with a non-zero status and
does not close your shell; inside a script with `set -e` that status
stops the script.

The files of a run by hand carry the prefix `manual-`: under the script's
names they would replace the nightly file of the same day and leave it beside
the other half of the pair. The script never touches them, so delete them by
hand:

```bash
(
  DUMP="$BACKUP_DIR/manual-db-$(date +%F).sql"
  docker compose -f docker-compose.prod.yml exec -T db \
    pg_dump -U agent_tasks -d agent_tasks > "$DUMP.partial" \
    || { echo "$(date '+%F %T') backup FAILED: pg_dump exited non-zero, partial dump at $DUMP.partial" >&2; exit 1; }
  tail -n 10 "$DUMP.partial" | grep -qx -- '-- PostgreSQL database dump complete' \
    || { echo "$(date '+%F %T') backup FAILED: no completion marker, dump cut off, partial dump at $DUMP.partial" >&2; exit 1; }
  mv "$DUMP.partial" "$DUMP"
)
```

`-T` keeps the output stream clean for the redirect. What to do with the
`.partial` file after a failure is under
[Leftovers of a failed step](#leftovers-of-a-failed-step).

### 2. Uploads volume

The compose file declares the volume without a `name:` key, so Docker
Compose prefixes it with the project name: on the host it is
`<project>_agent_tasks_uploads`. A host can hold more than one volume with
that suffix (for example after the project name changed), so take the one
the backend container actually mounts at `/app/uploads` (`-a` also finds a
stopped container) and stop if there is none (the bare `exit 1` is meant for
a script; when pasting into an interactive shell, leave that line out and
check that `echo "$UPLOADS_VOL"` printed a name):

```bash
BACKEND=$(docker compose -f docker-compose.prod.yml ps -aq backend)
UPLOADS_VOL=$(docker inspect --format \
  '{{range .Mounts}}{{if eq .Destination "/app/uploads"}}{{.Name}}{{end}}{{end}}' \
  "$BACKEND")
[ -n "$UPLOADS_VOL" ] || { echo "no uploads volume found" >&2; exit 1; }
echo "$UPLOADS_VOL"
```

Then tar the volume out with a throwaway container: the volume mounted
read-only at `/data`, `$BACKUP_DIR` mounted at `/backup`. As in step 1, the
archive is written under a name that `*.tgz` does not match and gets
its final name only after `tar` exited 0, because a failed or killed `tar`
leaves a truncated file under whatever name it was given. The block is a
subshell: pasted into an interactive shell, a failure ends the block with a
non-zero status and does not close your shell; inside a script with
`set -e` that status stops the script. A rerun on the same day overwrites
the `.partial` file, and the rename replaces an older archive of that day
only after success:

```bash
(
  ARCHIVE="$BACKUP_DIR/manual-uploads-$(date +%F).tgz"
  docker run --rm -v "$UPLOADS_VOL":/data:ro -v "$BACKUP_DIR":/backup alpine \
    tar czf "/backup/$(basename "$ARCHIVE").partial" -C /data . \
    || { echo "$(date '+%F %T') backup FAILED: tar exited non-zero, partial archive at $ARCHIVE.partial" >&2; exit 1; }
  mv "$ARCHIVE.partial" "$ARCHIVE" \
    || { echo "$(date '+%F %T') backup FAILED: could not rename $ARCHIVE.partial" >&2; exit 1; }
)
```

What to do with the `.partial` file after a failure is under
[Leftovers of a failed step](#leftovers-of-a-failed-step).
`tar tzf "$BACKUP_DIR/manual-uploads-$(date +%F).tgz"` lists the archive when you
want to check it.

The archive records the numeric owner of every file. The backend container
runs as the unprivileged `node` user (uid 1000), so a backup taken from an
install that already runs the non-root images carries uid 1000 owners; a
volume that was filled by older (root) images, or restored from such a
backup, carries root owners until it is chowned (step 3 of "Restoring").

### Leftovers of a failed step

A failed dump of step 1 leaves `manual-db-<date>.sql.partial` behind in
`$BACKUP_DIR`, and a failed or killed `tar` of step 2 leaves
`manual-uploads-<date>.tgz.partial`. Neither is a backup: their names end in
`.partial`, so `--check`, the restore commands and the
copy in step 3 do not pick them up, and the script never touches them. After
reading the error message, delete the file by its literal path and rerun the
step; a rerun on the same day overwrites it anyway. Do not rename it to make
a check pass, and note that a good archive of the same day is replaced only
when the rerun's `tar` succeeded. (The script itself leaves no `.partial`
files.)

### 3. Copy both off the host

A backup that only exists on the production host is not a backup. Copy
both artifacts and verify the copies arrived. Copy only a pair whose steps
1 and 2 both finished; never copy a `.partial` file. The block copies the
script's own pair of a date. For a pair made by hand (steps 1 and 2), set
`P=manual-`: it is then copied and verified the same way, and no `offhost-`
file is created, because that file would confirm the script's own pair of the
date, which this run did not copy. Run it after the backup of that date has
finished and never at the same time as `backup.sh`:

```bash
(
  D=YYYY-MM-DD
  P= # manual- for a pair made by hand
  scp -p "$BACKUP_DIR/${P}db-$D.sql" "$BACKUP_DIR/${P}uploads-$D.tgz" \
    ops@<backup-host>:/backups/ \
    || { echo "$(date '+%F %T') copy FAILED: scp exited non-zero, no offhost- file was created" >&2; exit 1; }
  remote="$(ssh ops@<backup-host> "cd /backups && sha256sum ${P}db-$D.sql ${P}uploads-$D.tgz")" \
    || { echo "$(date '+%F %T') copy NOT VERIFIED: no checksums from the backup host, no offhost- file was created" >&2; exit 1; }
  [ -n "$remote" ] \
    && [ "$remote" = "$(cd "$BACKUP_DIR" && sha256sum "${P}db-$D.sql" "${P}uploads-$D.tgz")" ] \
    || { echo "$(date '+%F %T') copy NOT VERIFIED: the checksums differ or are missing, no offhost- file was created" >&2; exit 1; }
  if [ -z "$P" ]; then : >"$BACKUP_DIR/offhost-$D"; fi
)
```

The last line is what tells the backup script that the pair of that date may
be deleted by age ([the Off-host confirmations
bullet](#the-backup-script)): the file is created only when the checksums of
the two copies on the backup host equal those of the two files here, taken
after the copy, and never by a failed step. Both hosts need `sha256sum`. One
gap remains: a `backup.sh` run that replaces a file after the block has hashed
it here and before the file is created is not noticed, so keep the two apart
in time. The content of the `offhost-` file is not read. `offhost-` names
belong to this scheme, and a name that only resembles one is ignored by the
script. In a `BACKUP_DIR` where no confirmation was ever used, a pair you copy
by hand without creating the file is still deleted by age; once confirmations
are in use it stays until you create the file. Files the script does not name
(`manual-*`, `pre-change-*`) are never removed by retention, so they need no
confirmation.
The block is a subshell: pasted into an interactive shell, a failure ends the
block with a non-zero status and does not close your shell; inside a script
with `set -e` that status stops the script.

Keep two more things off the host, because a restore on a new host needs
them and neither artifact holds them:

- **The deployment `.env`**, copied again whenever it changes. It holds the
  production secrets in plain text, so store it like a secret (a password
  manager or an encrypted store), not in a folder others can read.
- **The deployed commit** of each pair: note the output of
  `git rev-parse HEAD` from the deployment directory next to the two files.

## Restoring

Restore order: **database first, then uploads**. Keep the backend stopped
for the whole procedure so no request writes to a half-restored database
or reads an attachment whose bytes are not on the volume yet. The `db`
service must be running; if it is not, start it alone with
`docker compose -f docker-compose.prod.yml up -d db` and wait until
`docker compose -f docker-compose.prod.yml ps` reports it healthy.

On a newly provisioned host (the old one is lost), do
[Restoring on a new host](#restoring-on-a-new-host) first, then continue
with steps 2 and 3 here.

### Restoring on a new host

A new host has no containers and no volumes, and the uploads volume is
named after the compose project (`<project>_agent_tasks_uploads`, where
`<project>` is the `name:` at the top of `docker-compose.prod.yml` unless
`-p` or `COMPOSE_PROJECT_NAME` overrides it), so it has to come into
existence the way compose creates it before the archive can go into it.
Prerequisites, in this order:

1. **The checkout** of the repository on the deploy host, at the commit
   that matches the dump (the app version that was deployed when the dump
   was taken, noted in step 3 of Backing up). `migrate` re-runs
   `prisma db push` on every start, so a different commit applies, or
   refuses, a different schema on top of the restored data.
2. **The deployment `.env`** next to `docker-compose.prod.yml`, with the
   same secrets as the lost host: `SESSION_SECRET`, and
   `GITHUB_TOKEN_ENCRYPTION_KEY` and `SSO_ENCRYPTION_KEY` where they were
   set (the dump holds data encrypted with them). The `.env` is in
   neither artifact; it comes from the off-host copy that
   [step 3 of Backing up](#3-copy-both-off-the-host) asks for.
3. **The external `traefik` network** and a Traefik attached to it
   (`docs/self-hosting.md`, "Prerequisite: an external Traefik"). Without
   the network the `create` command below fails with `network traefik
   declared as external, but could not be found`, after it built the
   images and before it created any container or volume.
4. **The two artifacts** copied back from the off-host copy into a private
   `BACKUP_DIR` on this host (the reverse of
   [step 3 of Backing up](#3-copy-both-off-the-host)), the dump and the
   uploads archive from the same point in time. Keep the file times
   (`scp -p`), `--check` reads them:

   ```bash
   scp -p ops@<backup-host>:/backups/db-YYYY-MM-DD.sql \
     ops@<backup-host>:/backups/uploads-YYYY-MM-DD.tgz "$BACKUP_DIR"/
   ```

Build the images, then create the containers and the volumes without
starting `migrate` or `backend`. `create` builds only the image of the
service it names, so the `migrate` image is built first (without it,
`create` stops with `No such image` for the `migrate` container); `create`
then makes the `db`, `migrate` and `backend` containers and both volumes,
with their compose project prefix, and starts none of them:

```bash
docker compose -f docker-compose.prod.yml build migrate backend
docker compose -f docker-compose.prod.yml create backend
docker compose -f docker-compose.prod.yml up -d db
until [ "$(docker compose -f docker-compose.prod.yml ps db --format '{{.Health}}')" = healthy ]; do sleep 2; done
```

Run `create` on a new host only. On a host with a running stack it can
recreate containers. Do not use `up -d backend` here: it runs `migrate`
against the empty database and starts the app on it, and do not create
the uploads volume with `docker volume create`: a hand-made volume works
only if its name is exactly the prefixed one, and compose then warns that
it was not created by compose.

The archive has to go into the volume compose created, `<project>_agent_tasks_uploads`.
Step 3 below resolves that volume from the `backend` container, which
`create` made, so its lookup works unchanged. A volume with any other name
(for example the unprefixed `agent_tasks_uploads`) is not mounted by the
stack and stays unused: the backend would run with an empty uploads
volume. A volume made by `create` already belongs to uid 1000.

If the deployment uses the optional runtime role (`POSTGRES_APP_USER`
set in `.env`), create the role now, before the dump is loaded: roles are
not part of a dump, and without it the restore stops at the first
`GRANT` with `role "..." does not exist`. Use the `CREATE ROLE` statement
of `docs/grounding-migration.md`, "Runtime database role", with the role
name and password from `.env`; the grants come with the dump, and you
re-apply them after step 2 as described there:

```bash
docker compose -f docker-compose.prod.yml exec -T db \
  psql -U agent_tasks -d agent_tasks -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE <POSTGRES_APP_USER> LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '<POSTGRES_APP_PASSWORD>'"
```

Now continue with step 2 (skip step 1, there is no running backend) and
step 3. Finish with `docker compose -f docker-compose.prod.yml up -d`
instead of the `up -d backend` of step 4, so that the `frontend` starts as
well: on a new host nothing else starts it.

### 1. Stop the backend

```bash
docker compose -f docker-compose.prod.yml stop backend
```

### 2. Restore the database

Check the dump before the database is dropped. `psql -v ON_ERROR_STOP=1`
does not detect a dump that was cut off inside a `COPY` block: the data
rows that arrived load, the rest is silently missing and `psql` exits 0
(a dump killed inside a `COPY` restores with exit status 0 and only part of
the rows). Only the completion marker tells a complete
dump from such a file:

```bash
DUMP="$BACKUP_DIR"/db-YYYY-MM-DD.sql
tail -n 10 "$DUMP" | grep -qx -- '-- PostgreSQL database dump complete' \
  && echo "dump complete" || echo "DUMP INCOMPLETE: do not restore it, take an older one" >&2
```

Go on only after `dump complete`. The dump holds plain SQL with
`CREATE TABLE` statements, so restore it into an empty database. Recreating
the database drops every object in it first (the dump then rebuilds the
schema):

```bash
docker compose -f docker-compose.prod.yml exec -T db \
  dropdb -U agent_tasks --if-exists agent_tasks
docker compose -f docker-compose.prod.yml exec -T db \
  createdb -U agent_tasks -O agent_tasks agent_tasks
docker compose -f docker-compose.prod.yml exec -T db \
  psql -U agent_tasks -d agent_tasks -v ON_ERROR_STOP=1 -q \
  < "$DUMP"
```

If the deployment uses the optional separate runtime role
(`POSTGRES_APP_USER` / `POSTGRES_APP_PASSWORD`, see the backend
`DATABASE_URL` in `docker-compose.prod.yml` and the "Runtime database
role" section of `docs/grounding-migration.md`), re-apply its grants on
the restored database before starting the backend.

The dump holds the GitHub OAuth tokens encrypted. Start the backend with
the same `GITHUB_TOKEN_ENCRYPTION_KEY` (or, when it is unset, the same
`SESSION_SECRET`) as the instance that wrote the dump, otherwise those tokens
are unreadable and users reconnect GitHub (`docs/self-hosting.md`, "GitHub
token encryption").

### 3. Restore the uploads volume

Extract the archive into the same volume (resolve `UPLOADS_VOL` as in the
backup section, and set `BACKUP_DIR` as there, since the artifacts are
read from it). Restore the two artifacts as a pair from the same point
in time; if the volume already holds files from a newer state, back it up
or clear it first so stale orphans do not pile up:

```bash
docker run --rm -v "$UPLOADS_VOL":/data -v "$BACKUP_DIR":/backup:ro alpine \
  sh -c 'tar xzf /backup/uploads-YYYY-MM-DD.tgz -C /data && chown -R 1000:1000 /data'
```

The `chown` is part of the restore. The restore container runs as root and
`tar` keeps the owners recorded in the archive, so an archive taken before
the backend ran as `node` brings root-owned files and directories back; the
backend can read them but cannot store a new upload until the volume belongs
to uid 1000. The same `chown -R 1000:1000` fixes an existing uploads volume
once, when an install first moves to the non-root images
(`docs/self-hosting.md`, "Moving an existing install to the non-root
images").

### 4. Start the backend

```bash
docker compose -f docker-compose.prod.yml up -d backend
```

Starting the backend also re-runs the one-shot `migrate` service, which
applies `prisma db push` (without `--accept-data-loss`) to the database
(`Dockerfile.migrate`); restoring a dump taken from the app version being
deployed keeps that schema sync a no-op.

Then smoke-check: load the board, open a task that has an attachment, and
confirm the image renders (that exercises the restored database and the
restored volume together). On a new host, `docker compose -f
docker-compose.prod.yml up -d` (no service named) is the step-4 command:
it also starts `frontend`, and `docker compose -f docker-compose.prod.yml
ps` should then show `backend` and `frontend` healthy.

### Periodic restore probe

A dump that was never restored is a hope, not a backup. About once a
quarter, and after any change to the backup commands, restore the newest
dump into a throwaway database next to the live one and judge the result.
The probe never touches the `agent_tasks` database: it works on
`restore_probe`, and the `trap` drops that database again when the block
ends, a failed check included. An interrupted run (Ctrl-C, a closed
terminal) can leave it behind, a partial copy of production data: then drop
it with the command below the block. The exit status of `psql` is not
enough (see step 2), so the block fails unless the dump has its completion
marker, the restored database has as many tables as the dump has `CREATE
TABLE` statements, and the tables hold rows. The block is a subshell and
safe to paste (a failure ends it with a non-zero status, your shell stays
open):

```bash
(
  probe_compose() { docker compose -f docker-compose.prod.yml "$@"; }
  PROBE=restore_probe
  DUMP=$(ls -1 "$BACKUP_DIR"/db-*.sql | tail -n 1)
  echo "probing $DUMP"
  trap 'probe_compose exec -T db dropdb -U agent_tasks --if-exists "$PROBE"' EXIT
  tail -n 10 "$DUMP" | grep -qx -- '-- PostgreSQL database dump complete' \
    || { echo "probe FAILED: no completion marker in $DUMP" >&2; exit 1; }
  probe_compose exec -T db dropdb -U agent_tasks --if-exists "$PROBE" || exit 1
  probe_compose exec -T db createdb -U agent_tasks -O agent_tasks "$PROBE" || exit 1
  probe_compose exec -T db psql -U agent_tasks -d "$PROBE" -v ON_ERROR_STOP=1 -q < "$DUMP" \
    || { echo "probe FAILED: psql reported an error" >&2; exit 1; }
  WANT=$(grep -c '^CREATE TABLE ' "$DUMP")
  GOT=$(probe_compose exec -T db psql -U agent_tasks -d "$PROBE" -Atc \
    "select count(*) from pg_tables where schemaname = 'public'")
  ROWS=$(probe_compose exec -T db psql -U agent_tasks -d "$PROBE" -Atc \
    "select coalesce(sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0) from pg_tables where schemaname = 'public'")
  echo "tables in dump: $WANT, restored: $GOT, rows restored: $ROWS"
  [ "$WANT" = "$GOT" ] && [ "$ROWS" -gt 0 ] \
    || { echo "probe FAILED: table count differs or no rows" >&2; exit 1; }
  echo "probe OK"
)
```

After an interrupted run:

```bash
docker compose -f docker-compose.prod.yml exec -T db \
  dropdb -U agent_tasks --if-exists restore_probe
```

The probe ends with `probe OK`; anything else is a failed probe, to be
treated like a failed backup. It needs free disk for a second copy of the
data in the `db` volume until the trap has dropped it. Compare the printed
row count with what you expect (a count far below the live row counts
means a smaller or older dump). The probe judges the dump, not the uploads
archive; check that one with `tar tzf` on the archive.

## Applying a destructive schema change

The `migrate` service never passes `--accept-data-loss`. When Prisma prints a
data-loss warning for a schema change, `prisma db push` exits non-zero,
`migrate` fails, and `backend` does not start. The database keeps its old
schema and data. The warning is not limited to changes that lose rows: adding
any UNIQUE constraint triggers it whether or not the column holds duplicates.
Other triggers are dropping a populated column or table and type changes
Prisma cannot apply losslessly.

What a failed `migrate` does to a running stack (`backend` depends on
`migrate` with `service_completed_successfully`):

- `docker compose up -d` exits 1. A service whose config and image are
  unchanged keeps running, but a deploy that ships a destructive schema change
  does not leave the backend unchanged: `backend/Dockerfile` copies
  `backend/prisma` and runs `prisma generate`, so the backend image changes
  and the backend is always recreated. The frontend (`frontend/Dockerfile`
  runs `COPY . .` and does not pin the build id) is usually recreated too.
- A recreated service is replaced by a new container left in `Created` state,
  never started. So the whole site, UI and API, is down until the deploy is
  resolved.
- agent-relay then rolls back automatically (`rollbackIfEnabled` in
  `src/deploy/engine.ts`: `git reset --hard` to the commit before the deploy,
  the critical preflights, `docker compose build`, `docker compose up -d`,
  and, on current agent-relay releases, a health check of the rolled-back
  stack at the end). The rolled-back stack runs the old schema's push, which
  succeeds against the untouched data. If the rollback is blocked (for
  example by a preflight), the site stays down until someone fixes that.
  This rollback assumes the database still matches the old schema; when the
  deploy had already applied its schema change, the rollback's own `migrate`
  fails and the site stays down
  ([When the rollback's migrate fails](#when-the-rollbacks-migrate-fails)).

### When the rollback's migrate fails

The case above assumes the database still holds the old schema: the forward
`migrate` failed, so the deploy changed nothing there. A deploy can also
apply its schema change and fail only afterwards, when the change is
additive (a new table, a new column): `migrate` succeeds, `backend` starts,
and the deploy then fails the health gate (`.relay.yml`: `health:
/api/health`, `rollback: true`), so agent-relay rolls back.

The rollback resets the checkout to the old commit, rebuilds its images and
runs `docker compose up -d`, which starts with the old schema's `prisma db
push` (`Dockerfile.migrate`). The database now holds the new table or
column, which the old schema does not list, so the push wants to drop it;
dropping a populated column or table is data loss, and without
`--accept-data-loss` the push exits non-zero (`Dockerfile.migrate`). Then
`migrate` exits 1, `backend` waits on it (`depends_on: migrate: condition:
service_completed_successfully` in `docker-compose.prod.yml`) and stays
`Created`, `frontend` never starts either (it waits on `backend` in the
same file), `up -d` exits 1 and the rollback ends with the site down. How
full the new objects are decides the drop: a new nullable column nothing
has written yet drops without a warning, while a non-null column added with
a default to a populated table was written into on every existing row the
moment it was added.

To confirm it:

- agent-relay's log shows the rollback ending at its failed
  `docker compose up` step. That holds on every release: the rollback's
  health check of the rolled-back stack only runs once `compose up`
  succeeded, so here no health-check step follows the failed one and no
  `ROLLBACK UNHEALTHY` line appears. A `ROLLBACK UNHEALTHY` line means
  `compose up` succeeded and the site is down for a different reason,
- `docker compose -f docker-compose.prod.yml ps -a` shows `migrate` exited
  1 and `backend` in `Created` state,
- `docker compose -f docker-compose.prod.yml logs migrate` shows Prisma's
  data-loss warning for the drop of the new objects.

Then recover, choosing the schema the data should end on:

1. Roll forward: the new schema is already in place, so fix what failed the
   health check upstream and let relay deploy again (the rollback reset the
   deploy checkout to the old commit, so the fix must land on the deploy
   branch), and the regular `migrate` push finds nothing to change. Nothing
   is lost, and it is the only path that keeps rows already written into
   the new objects.
2. Go back to the old schema on purpose, accepting that the new objects and
   their rows are dropped. First take a fresh dump as step 4 of the
   procedure below does ([Backing up, step 1](#1-database-dump)), then run
   that procedure's one-off from step 5: the rollback rebuilt the old
   image, whose schema no longer lists the new objects, so the flagged
   push drops them; the backend needs no stop step, it never started. Then
   bring the stack up:

   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-deps migrate sh -c \
     'npx prisma db push --schema=/app/backend/prisma/schema.prisma --skip-generate --accept-data-loss'
   docker compose -f docker-compose.prod.yml up -d
   ```

   The bad commit is still on the upstream deploy branch. Before relay
   deploys again, revert it there (or fix it, as in path 1); until then,
   trigger no relay deploy, or the next deploy pulls the commit again and
   the rollback's failing push returns.

3. When the live database cannot be handed to the old schema's push at
   all (the tell is that path 2's flagged push itself fails, or that the
   forward deploy also changed existing data the old code cannot read),
   restore the newest dump taken **before** the failed deploy, with the
   backend stopped, as in [Restoring](#restoring). That dump predates the
   schema change; when no other deploy changed the schema since that dump,
   it matches the old schema and the `migrate` push the restore re-runs is
   a no-op (otherwise that push applies the schema changes made in between). A dump taken after the schema change does
   not work here, path 2's fresh dump included: it holds the new objects
   and their rows, so that push wants to drop them and fails again.
   Restore the uploads archive from the same point in time with it, as
   [Restoring](#restoring) requires, at the cost of everything written
   since that dump. No path back to the old schema keeps data written
   into the new objects; when that data must survive, fix the health
   check and take path 1. As in path 2, the bad commit is still on the
   upstream deploy branch: revert it there (or fix it, as in path 1)
   before relay deploys again, and trigger no relay deploy until then.
   Restoring step 4 starts only `backend`, and the rollback left `frontend`
   in `Created`: after it, bring the rest of the stack up with
   `docker compose -f docker-compose.prod.yml up -d`, as in path 2.

Prevention: the rollback's push drops every object the previous commit's
schema does not list, whatever its nullability; the drop fails only when
the object holds data. So "additive, nullable" is not what keeps a code
rollback safe: no object a deploy adds is listed by the previous commit's
schema, so its rollback's push wants to drop all of it, and only an empty
one goes quietly. To keep a code rollback safe, ship a schema addition in
its own deploy, before the code that writes to it: the previous commit's
schema then already lists the new object, nothing has written into it, and
the rollback's push finds nothing to drop. Also avoid non-null columns
with a default on populated tables: the default lands in every existing
row as the column is added, so the object holds data from the first
deploy even when no query ever wrote to it.

To apply a destructive change on purpose, on the host:

1. Fast-forward the deploy branch to the new commit
   (`git pull origin <branch>`).
2. Build the new images:

   ```bash
   docker compose -f docker-compose.prod.yml build migrate backend
   ```

3. Stop the backend (required, so it does not serve requests against the
   changed schema):

   ```bash
   docker compose -f docker-compose.prod.yml stop backend
   ```

4. Back up the database as in [Backing up, step 1](#1-database-dump), with
   `DUMP="$BACKUP_DIR/pre-change-$(date +%F-%H%M%S).sql"` in place of the block's
   `DUMP=` line. The script never touches that name; under `db-<date>.sql` a later run
   of the same day would replace the file with a dump of the changed schema.
   The dump lands in `$BACKUP_DIR` (set it as in that section), outside the deploy checkout (an untracked
   file there makes relay's `git_clean` preflight block the next deploy)
   and readable only by you. Step 1 gives the file its final `.sql` name only
   after `pg_dump` exited 0 and the completion marker was found, so continue
   only when that block finished without a failure message (a file named
   `.partial` is not a dump).
5. Run the push once, with the flag, from a one-off container of the new
   `migrate` image (the command override replaces the image's `CMD`):

   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-deps migrate sh -c \
     'npx prisma db push --schema=/app/backend/prisma/schema.prisma --skip-generate --accept-data-loss'
   ```
6. Redeploy as usual. The regular `migrate` push now finds nothing to change,
   and the three SQL steps (`grounding-github-fence.sql`,
   `record-work-claimants.sql`, `clear-terminal-claims.sql`) run after it.

To abort before step 5 (for example when the dump is empty), reset the deploy
checkout to the previous commit and rebuild before starting the backend again
(from the base-image pinning onward, the rebuild uses the base images pinned by digest in that commit):
the images built in step 2 already carry the new schema, so starting the
backend on them runs the failing `migrate` again. The destructive commit is
still on the upstream deploy branch. Before relay deploys again, revert it
upstream or complete steps 1-6; until then, trigger no relay deploy.
Otherwise the next relay deploy pulls it, `migrate` fails, and the site is
down until the automatic rollback completes.

After step 5, rolling back the images no longer brings the data back. To
recover, reset the deploy checkout to the previous commit, rebuild, restore
the `pre-change-<date>-<time>.sql` of step 4 with the backend stopped (as in
[Restoring](#restoring), with `DUMP` set to that file), then start
the backend. As when aborting, the destructive commit is still upstream:
before relay deploys again, revert it upstream, and trigger no relay deploy
until then.

Do not add the flag to `Dockerfile.migrate`, `docker-compose.prod.yml` or
`.relay.yml`.

## Disk hygiene

A production deploy runs through agent-relay (runbook:
`docs/okf/deploy.md`), whose pre-update hook is `docker compose -f
docker-compose.prod.yml build --pull` (`.relay.yml`), so every deploy
builds new images and the superseded ones stay on disk. `.relay.yml`
deliberately has no `post_update` hook: a prune wired in there could
delete the image a rollback still needs while the deploy is not yet known
good, so pruning stays a manual step, done after a deploy you have
verified healthy, on a host `.relay.yml` sizes at 7.7 GB shared with ~25
containers:

```bash
docker image prune -f
df -h
docker system df
```

`docker image prune -f` removes dangling images only. The app services in
`docker-compose.prod.yml` are built, not pulled (`build:` keys, no tagged
`image:`), so each deploy retags the image name and the previous release's
image becomes dangling: `-f` removes it too. That is safe, because a
rollback does not start a kept image, it rebuilds the previous commit (see
[Applying a destructive schema change](#applying-a-destructive-schema-change))
and reuses the builder cache. Do not use `docker image prune -a` or a
`docker system prune -a`: they also remove unused tagged base images and
build layers that rebuild would reuse, which turns the next rollback into a
cold full rebuild on this small host. Check disk
usage after every deploy (`df -h` for the filesystem, `docker system df`
for what Docker holds) and treat about 80 % full as the act-now watermark,
before the next deploy rather than after a failed one: first delete
backups in `$BACKUP_DIR` whose off-host copies
[Copy both off the host](#3-copy-both-off-the-host) has verified, then
prune again;
if space is still tight, remove stopped containers and unused volumes you
have confirmed you do not need.

The nightly backup guards this filesystem itself: before `pg_dump`,
`scripts/backup.sh` reads the space available to the file system of
`$BACKUP_DIR` with `df -Pk` and refuses (exit 1, nothing written, the lock
released) when it is less than the larger of `BACKUP_MIN_FREE_MB` (default
1024 MB) and twice the newest complete pair. A failed run removes no old
pair, so such a refusal asks for the same action as the watermark above:
verify the off-host copies of the pairs you no longer need
([Copy both off the host](#3-copy-both-off-the-host)), delete them, and
run the script again; `BACKUP_MIN_FREE_MB` moves only the floor, never
the demand for twice the newest pair. When only the newest complete pair is
left and twice it no longer fits, deleting old pairs and lowering the floor
do not help: what to do then is the "Free space" bullet of
[The backup script](#the-backup-script). A run that keeps refusing with an
unchanged disk is the sign of the other failure: once off-host confirmations
are in use and a copy job stops confirming, no old pair is removed, so the
pairs pile up until this same check stops new dumps. No old pair is lost that
way, but from then on **no new backup is written**, and repairing the copy job
alone does not change that: retention runs only after a successful dump, so
even pairs that are confirmed by then stay. Repair the copy job, then delete
old pairs by hand that have their `offhost-YYYY-MM-DD` file (for any other,
run [step 3](#3-copy-both-off-the-host) first), remove each file together with
its pair, and run the script again; until a run succeeds there is no new
backup.

## Related

- `docs/self-hosting.md`: rotating the database password on a live
  volume, the external Traefik prerequisite, uptime monitoring for
  unhealthy containers.
- `docs/attachments.md`: storage location and limits of the uploads
  volume.
- `docs/grounding-migration.md`: capture a database backup before an
  authorized migration and exercise the restore in isolation.
