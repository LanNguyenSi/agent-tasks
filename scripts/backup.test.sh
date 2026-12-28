#!/usr/bin/env bash
# Tests for scripts/backup.sh. A stub `docker` on PATH stands in for the stack, so
# no daemon is needed, and the script runs from a copy in a temporary checkout, so
# nothing is ever written into this repository. The script runs with the same bash
# as this file (`/bin/bash scripts/backup.test.sh` covers bash 3.2).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/backup.test.XXXXXX")" || exit 1
WORK="$(cd "$WORK" && pwd -P)"
trap 'chmod -R u+rwx "$WORK"; rm -rf "$WORK"' EXIT

CHECKOUT="$WORK/checkout"
BIN="$WORK/bin"
mkdir -p "$CHECKOUT/scripts" "$CHECKOUT/sub" "$BIN" "$WORK/home"
cp -p "$SCRIPT_DIR/backup.sh" "$CHECKOUT/scripts/backup.sh"
: >"$CHECKOUT/docker-compose.prod.yml"
SCRIPT="$CHECKOUT/scripts/backup.sh"

TODAY=2001-03-15
VOLUME=agent-tasks_agent_tasks_uploads
IMAGE=sha256:0123abcd
MARKER='-- PostgreSQL database dump complete'

# what the stub returns for a good run: the marker is not the last line
{
  printf -- '-- PostgreSQL database dump\nINSERT INTO t VALUES (1);\n'
  printf '%s\n--\n\n\\unrestrict abc123\n\n' "$MARKER"
} >"$WORK/dump.sql"
mkdir "$WORK/upload-files"
echo "an attachment" >"$WORK/upload-files/a.txt"
tar czf "$WORK/uploads.tgz" -C "$WORK/upload-files" .

cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
case "$*" in
  "compose -f "*" exec -T db pg_dump -U agent_tasks -d agent_tasks")
    # like the real `exec -T`, which reads whatever is on its stdin
    [ -z "${FAKE_READS_STDIN:-}" ] || cat >/dev/null
    if [ -n "${FAKE_HOLD:-}" ]; then
      : >"$FAKE_HOLD.started"
      for _ in $(seq 1 200); do [ -e "$FAKE_HOLD" ] || break; sleep 0.05; done
    fi
    [ -z "${FAKE_CLOCK_JUMP:-}" ] || echo "$FAKE_CLOCK_JUMP" >"$FAKE_CLOCK"
    case "${FAKE_DUMP:-ok}" in
      ok) cat "$FAKE_WORK/dump.sql" ;;
      fail) cat "$FAKE_WORK/dump.sql"; exit 1 ;;
      empty) ;;
      no_marker) echo "INSERT INTO t VALUES (1);" ;;
      marker_in_row) echo "INSERT INTO t VALUES ('$FAKE_MARKER');" ;;
      marker_then) echo "$FAKE_MARKER"; for i in $(seq 1 "$FAKE_LINES_AFTER"); do echo "line $i"; done ;;
    esac ;;
  "compose -f "*" ps -aq backend")
    case "${FAKE_PS:-ok}" in ok) printf 'cid1\ncid2\n' ;; none) ;; fail) exit 1 ;; esac ;;
  "inspect --format "*'"/app/uploads"'*" cid1")
    case "${FAKE_VOLUME:-ok}" in ok) echo "$FAKE_VOLUME_NAME" ;; none) echo ;; fail) exit 1 ;; esac ;;
  "inspect --format {{.Image}} cid1")
    [ "${FAKE_IMAGE:-ok}" = ok ] || exit 1
    echo "$FAKE_IMAGE_ID" ;;
  "run --rm --pull never --network none --log-driver none --user 0:0 -v "*":/data:ro --entrypoint tar "*" czf - -C /data .")
    case "${FAKE_TAR:-ok}" in
      ok) cat "$FAKE_WORK/uploads.tgz" ;;
      changed) cat "$FAKE_WORK/uploads.tgz"; exit 1 ;;
      changed_cut) head -c 20 "$FAKE_WORK/uploads.tgz"; exit 1 ;;
      exit2) cat "$FAKE_WORK/uploads.tgz"; exit 2 ;;
      truncated) head -c 20 "$FAKE_WORK/uploads.tgz" ;;
      empty) ;;
    esac ;;
  *) echo "stub docker: unexpected call: $*" >&2; exit 9 ;;
esac
STUB

cat >"$BIN/date" <<'STUB'
#!/bin/sh
[ "$*" != "${FAKE_DATE_FAIL:-}" ] || exit 1
if [ "$*" = "+%F" ] && [ -f "$FAKE_CLOCK" ]; then cat "$FAKE_CLOCK"; else exec /bin/date "$@"; fi
STUB

# fails the one rename whose arguments match FAKE_MV_FAIL; one that matches
# FAKE_MV_THEN_FAIL is done and still reported as failed
cat >"$BIN/mv" <<'STUB'
#!/usr/bin/env bash
if [ -n "${FAKE_MV_FAIL:-}" ]; then
  case "$*" in *$FAKE_MV_FAIL) echo "stub mv: refused" >&2; exit 1 ;; esac
fi
if [ -n "${FAKE_MV_THEN_FAIL:-}" ]; then
  case "$*" in *$FAKE_MV_THEN_FAIL) /bin/mv "$@"; exit 1 ;; esac
fi
exec /bin/mv "$@"
STUB
cat >"$BIN/stat" <<'STUB'
#!/bin/sh
[ -z "${FAKE_STAT_FAIL:-}" ] || exit 1
exec /usr/bin/stat "$@"
STUB

# the script must ask for the resolved backup directory with exactly -Pk (1024
# blocks): any other spelling of the request is a bug and fails the case visibly.
# With $FAKE_DF_FILE it prints that file (and $FAKE_DF_ERR on stderr), otherwise a
# file system with plenty of space; the long device name and the mount point with
# a space stand where a reader of the wrong column, or one that trusts `df` to
# wrap lines, would go wrong
cat >"$BIN/df" <<'STUB'
#!/bin/sh
if [ "$#" -ne 2 ] || [ "$1" != -Pk ] || [ "$2" != "${FAKE_DF_DIR:-}" ]; then
  echo "stub df: unexpected call: $* (expected -Pk $FAKE_DF_DIR)" >&2
  exit 9
fi
if [ -f "${FAKE_DF_FILE:-}" ]; then
  cat "$FAKE_DF_FILE"
  [ -z "${FAKE_DF_ERR:-}" ] || printf '%s\n' "$FAKE_DF_ERR" >&2
  exit "${FAKE_DF_RC:-0}"
fi
printf '%s\n%s\n' \
  'Filesystem     1024-blocks     Used Available Capacity Mounted on' \
  '/dev/a-very-long-device-name-for-the-backup-partition-0123456789 999999999 1000 999998999 1% /mnt/agent tasks/backups'
STUB

# refuses the removal whose arguments contain FAKE_RM_FAIL. With FAKE_RM_KEEP,
# like `rm` on a file that cannot be removed: the argument ending in it stays,
# the others go, and the status is 1
cat >"$BIN/rm" <<'STUB'
#!/usr/bin/env bash
if [ -n "${FAKE_RM_KEEP:-}" ]; then
  args=()
  kept=0
  for a in "$@"; do
    case "$a" in *"$FAKE_RM_KEEP") kept=1 ;; *) args+=("$a") ;; esac
  done
  /bin/rm "${args[@]}" || exit 1
  exit "$kept"
fi
if [ -n "${FAKE_RM_FAIL:-}" ]; then
  case "$*" in *"$FAKE_RM_FAIL"*) echo "stub rm: refused" >&2; exit 1 ;; esac
fi
exec /bin/rm "$@"
STUB
chmod +x "$BIN/docker" "$BIN/date" "$BIN/mv" "$BIN/stat" "$BIN/rm" "$BIN/df"

passed=0
failed=0
check() { # <name> <command...>: one assertion
  local name="$1"
  shift
  if "$@"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    echo "FAIL: $name (rc=${rc:-?})"
    printf '%s\n' "${out:-}" | sed 's/^/    | /'
  fi
}

# run <dir> [VAR=value ...] [-- argument ...]; sets rc and out. Runs from $RUN_CWD.
# With RUN_ERR set to a file, stdout and stderr are kept apart as well: $out is
# both (as always), $out1 is stdout only and $out2 is stderr only.
RUN_CWD=/
RUN_SCRIPT="$SCRIPT"
RUN_PATH="$BIN:/usr/bin:/bin"
RUN_ERR=""
run() {
  local dir="$1"
  shift
  local -a vars
  local dfdir
  case "$dir" in /*) dfdir="$dir" ;; *) dfdir="$RUN_CWD/$dir" ;; esac
  vars=(PATH="$RUN_PATH" HOME="$WORK/home" FAKE_LOG="$WORK/docker.log" FAKE_WORK="$WORK"
    FAKE_CLOCK="$WORK/clock" FAKE_MARKER="$MARKER" FAKE_VOLUME_NAME="$VOLUME" FAKE_IMAGE_ID="$IMAGE"
    FAKE_DF_FILE="$WORK/df.out" FAKE_DF_DIR="$dfdir")
  [ -z "$dir" ] || vars+=(BACKUP_DIR="$dir")
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
    vars+=("$1")
    shift
  done
  [ "$#" -eq 0 ] || shift
  : >"$WORK/docker.log"
  echo "$TODAY" >"$WORK/clock"
  rc=0
  out2=""
  if [ -n "$RUN_ERR" ]; then
    out="$(cd "$RUN_CWD" && env -i "${vars[@]}" "$BASH" "$RUN_SCRIPT" "$@" 2>"$RUN_ERR")" || rc=$?
    out1="$out"
    out2="$(cat "$RUN_ERR")"
    out="$out
$out2"
  else
    out="$(cd "$RUN_CWD" && env -i "${vars[@]}" "$BASH" "$RUN_SCRIPT" "$@" 2>&1)" || rc=$?
    out1="$out"
  fi
}

mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
mtime_of() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }
# every entry below a directory with its content
snapshot() {
  (cd "$1" && find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r f; do
    if [ -f "$f" ]; then echo "$f $(cksum <"$f")"; else echo "$f"; fi
  done)
}
names() { (cd "$1" && find . -mindepth 1 | LC_ALL=C sort | tr '\n' ' '); }
seed_dump() { printf 'SELECT %s;\n%s\n\n' "'$2'" "$MARKER" >"$1/db-$2.sql"; }
seed_archive() { cp "$WORK/uploads.tgz" "$1/uploads-$2.tgz"; }
seed_pair() { seed_dump "$1" "$2"; seed_archive "$1" "$2"; }
# age_file <hours> <file>
age_file() {
  local at stamp
  at=$(($(/bin/date +%s) - $1 * 3600))
  stamp="$(/bin/date -d "@$at" +%Y%m%d%H%M.%S 2>/dev/null || /bin/date -r "$at" +%Y%m%d%H%M.%S)"
  touch -t "$stamp" "$2"
}
says() { grep -F -- "$1" <<<"$out" >/dev/null; }
says_err() { grep -F -- "$1" <<<"${out2:-}" >/dev/null; }
no_says_out1() { ! grep -F -- "$1" <<<"${out1:-}" >/dev/null; }
# the words of a listing in one order, so a table can state them in any order
words_sorted() { tr ' ' '\n' <<<"$1" | grep . | LC_ALL=C sort | tr '\n' ' '; }
# the file the copy job leaves once the pair of a date is verified off the host
seed_marker() { : >"$1/offhost-$2"; }
no_docker() { [ ! -s "$WORK/docker.log" ]; }
# KiB of the pair of a date, per file rounded up: the same unit the check counts in
pair_kb_of() { # <dir> <date>
  local f bytes sum=0
  for f in "$1/db-$2.sql" "$1/uploads-$2.tgz"; do
    [ -f "$f" ] || continue
    bytes=$(( $(wc -c <"$f") ))
    sum=$((sum + (bytes + 1023) / 1024))
  done
  echo "$sum"
}
# a complete dump of just over 600 KiB: twice it beats the default floor
seed_big_pair() {
  { for _ in $(seq 1 614); do printf -- '-- %01022d\n' 0; done; printf '%s\n\n' "$MARKER"; } >"$1/db-$2.sql"
  seed_archive "$1" "$2"
}
write_df() { # <available KiB> [spaced | percent]
  if [ "${2:-}" = percent ]; then
    # a share name with words that look like the Capacity column
    printf '%s\n%s\n' 'Filesystem     1024-blocks     Used Available Capacity Mounted on' \
      "//nas/a b 4 5 99% 6 x 7 88% 1 2 3 50%off 100% 999999999 1000 $1 1% /mnt" >"$WORK/df.out"
  elif [ "${2:-}" = spaced ]; then
    # a share name with spaces: the Available column is no longer the fourth word
    printf '%s\n%s\n' 'Filesystem     1024-blocks     Used Available Capacity Mounted on' \
      "server:/volume with space 999999999 1000 $1 1% /mnt/agent tasks" >"$WORK/df.out"
  else
    printf '%s\n%s\n' 'Filesystem     1024-blocks     Used Available Capacity Mounted on' \
      "/dev/x 999999999 1000 $1 1% /mnt" >"$WORK/df.out"
  fi
}

# ---- a good run ------------------------------------------------------------

compose_call="compose -f $CHECKOUT/docker-compose.prod.yml"
expected_calls="$compose_call exec -T db pg_dump -U agent_tasks -d agent_tasks
$compose_call ps -aq backend
inspect --format {{range .Mounts}}{{if eq .Destination \"/app/uploads\"}}{{.Name}}{{end}}{{end}} cid1
inspect --format {{.Image}} cid1
run --rm --pull never --network none --log-driver none --user 0:0 -v $VOLUME:/data:ro --entrypoint tar $IMAGE czf - -C /data ."

# the caller's umask decides nothing: table of umasks
for mask in 000 022 277; do
  d="$WORK/good_$mask/nested"
  old_mask="$(umask)"
  umask "$mask"
  run "$d"
  umask "$old_mask"
  check "umask $mask: exit 0" [ "$rc" -eq 0 ]
  check "umask $mask: exactly the pair" [ "$(names "$d")" = "./db-$TODAY.sql ./uploads-$TODAY.tgz " ]
  check "umask $mask: dump content" cmp -s "$d/db-$TODAY.sql" "$WORK/dump.sql"
  check "umask $mask: archive content" cmp -s "$d/uploads-$TODAY.tgz" "$WORK/uploads.tgz"
  check "umask $mask: modes" [ "$(mode_of "$d/db-$TODAY.sql") $(mode_of "$d/uploads-$TODAY.tgz") $(mode_of "$d")" = "600 600 700" ]
done
check "docker calls: compose file of the checkout, volume and image of the backend" \
  [ "$(cat "$WORK/docker.log")" = "$expected_calls" ]

d="$WORK/existing"
mkdir -m 755 "$d"
seed_pair "$d" "$TODAY"
run "$d"
check "existing directory: exit 0" [ "$rc" -eq 0 ]
check "existing directory keeps its mode" [ "$(mode_of "$d")" = 755 ]
check "same day rerun replaces the dump" cmp -s "$d/db-$TODAY.sql" "$WORK/dump.sql"
check "same day rerun leaves only the pair" [ "$(names "$d")" = "./db-$TODAY.sql ./uploads-$TODAY.tgz " ]

# as from cron: a PATH with nothing but docker, any directory, started directly or
# through an absolute or a relative symlink, BACKUP_DIR relative to that directory
mkdir "$WORK/cron" "$WORK/cron/links"
ln -s "$SCRIPT" "$WORK/cron/links/absolute"
ln -s "../../checkout/scripts/backup.sh" "$WORK/cron/links/relative"
for via in "$SCRIPT" "$WORK/cron/links/absolute" "$WORK/cron/links/relative"; do
  d="$WORK/cron/out_${via##*/}"
  RUN_SCRIPT="$via" RUN_CWD="$WORK/cron" RUN_PATH="$BIN" run "out_${via##*/}"
  check "cron via ${via##*/}: exit 0" [ "$rc" -eq 0 ]
  check "cron via ${via##*/}: pair relative to the working directory" [ -f "$d/uploads-$TODAY.tgz" ]
  check "cron via ${via##*/}: compose file of the checkout" grep -qF -- "$compose_call exec" "$WORK/docker.log"
done
check "the script is executable" [ -x "$SCRIPT_DIR/backup.sh" ]

d="$WORK/window"
run "$d" FAKE_DUMP=marker_then FAKE_LINES_AFTER=9
check "marker as the 10th line from the end counts" [ "$rc" -eq 0 ]

d="$WORK/changed"
run "$d" FAKE_TAR=changed
check "tar status 1 with an intact archive: exit 0" [ "$rc" -eq 0 ]
check "tar status 1: the pair is written" [ "$(names "$d")" = "./db-$TODAY.sql ./uploads-$TODAY.tgz " ]
check "tar status 1: logged" says "files changed while the uploads archive was written"

echo "left on stdin" >"$WORK/stdin"
left="$({ run "$WORK/stdin_run" FAKE_READS_STDIN=1; cat; } <"$WORK/stdin")"
check "a run leaves the caller's stdin unread" [ "$left" = "left on stdin" ]

# ---- a failed run changes nothing ------------------------------------------

n=0
while IFS='|' read -r label vars reason; do
  n=$((n + 1))
  d="$WORK/fail_$n"
  mkdir "$d"
  seed_pair "$d" 2001-01-01 # older than KEEP_DAYS: retention must not run
  seed_pair "$d" 2001-03-14
  seed_pair "$d" "$TODAY"
  before="$(snapshot "$d")"
  # shellcheck disable=SC2086
  run "$d" $vars
  check "$label: exit 1" [ "$rc" -eq 1 ]
  check "$label: says why" says "$reason"
  check "$label: nothing added, changed or removed, no lock left" [ "$(snapshot "$d")" = "$before" ]
done <<'ROWS'
pg_dump fails|FAKE_DUMP=fail|pg_dump failed
empty dump|FAKE_DUMP=empty|no completion marker
no marker|FAKE_DUMP=no_marker|no completion marker
marker inside a row|FAKE_DUMP=marker_in_row|no completion marker
marker as the 11th line from the end|FAKE_DUMP=marker_then FAKE_LINES_AFTER=10|no completion marker
compose ps fails|FAKE_PS=fail|cannot look up the backend container
no backend container|FAKE_PS=none|no backend container
inspect of the volume fails|FAKE_VOLUME=fail|cannot inspect
no uploads volume|FAKE_VOLUME=none|no volume at /app/uploads
inspect of the image fails|FAKE_IMAGE=fail|cannot inspect
tar exits 2 with an intact archive|FAKE_TAR=exit2|tar of the uploads volume failed (exit 2)
tar status 1 with a broken archive|FAKE_TAR=changed_cut|fails gzip -t
archive cut off|FAKE_TAR=truncated|fails gzip -t
archive empty|FAKE_TAR=empty|fails gzip -t
dump cannot be set aside|FAKE_MV_FAIL=/.backup.lock/previous-db-2001-03-15.sql|cannot set the previous dump aside
archive cannot be set aside|FAKE_MV_FAIL=/.backup.lock/previous-uploads-2001-03-15.tgz|cannot set the previous archive aside
dump cannot be published|FAKE_MV_FAIL=/.backup.lock/db.sql*|cannot publish
archive cannot be published|FAKE_MV_FAIL=/.backup.lock/uploads.tgz*|cannot publish
archive moved but reported as failed|FAKE_MV_THEN_FAIL=/.backup.lock/uploads.tgz*|cannot publish
ROWS

# without an older pair of the same day there is nothing to restore, only to drop
for fault in FAKE_MV_FAIL FAKE_MV_THEN_FAIL; do
  d="$WORK/first_$fault"
  run "$d" "$fault=/.backup.lock/uploads.tgz*"
  check "failed first publish ($fault): exit 1" [ "$rc" -eq 1 ]
  check "failed first publish ($fault): no file under a final name, no lock" [ -z "$(names "$d")" ]
done

d="$WORK/no_restore"
mkdir "$d"
seed_pair "$d" "$TODAY"
old_dump="$(cksum <"$d/db-$TODAY.sql")"
run "$d" FAKE_MV_FAIL="/db-$TODAY.sql"
check "restore fails too: exit 1" [ "$rc" -eq 1 ]
check "restore fails too: says where the files are" says "previous files are kept in $d/.backup.lock"
check "restore fails too: the previous dump is kept in the lock" \
  [ "$(cksum <"$d/.backup.lock/previous-db-$TODAY.sql")" = "$old_dump" ]

# ---- where BACKUP_DIR may be -----------------------------------------------

mkdir "$WORK/outside"
ln -s "$CHECKOUT" "$WORK/outside/to-checkout"
ln -s "$CHECKOUT/sub" "$WORK/outside/to-sub"
ln -s "$WORK/nowhere" "$WORK/outside/dangling"
: >"$WORK/outside/file"
before="$(names "$CHECKOUT")"
while IFS='|' read -r label cwd dir reason; do
  for arg in "" --check; do
    # shellcheck disable=SC2086
    RUN_CWD="$cwd" run "$dir" -- $arg
    check "$label $arg: exit 2" [ "$rc" -eq 2 ]
    check "$label $arg: says why" says "$reason"
    check "$label $arg: nothing written, docker not called" no_docker
    check "$label $arg: checkout untouched" [ "$(names "$CHECKOUT")" = "$before" ]
  done
done <<ROWS
the checkout itself|/|$CHECKOUT|inside the checkout
a new directory in the checkout|/|$CHECKOUT/new/deeper|inside the checkout
through ..|/|$WORK/outside/../checkout/sub|inside the checkout
through a symlink|/|$WORK/outside/to-checkout/backups|inside the checkout
through a symlink to a subdirectory|/|$WORK/outside/to-sub|inside the checkout
through a symlink and ..|/|$WORK/outside/to-sub/..|inside the checkout
relative, from inside the checkout|$CHECKOUT/sub|backups|inside the checkout
.. behind a missing directory|/|$WORK/outside/missing/../../checkout/x|does not exist
a file|/|$WORK/outside/file|is not a directory
below a file|/|$WORK/outside/file/x|is not a directory
a dangling symlink|/|$WORK/outside/dangling|is not a directory
ROWS

# a CDPATH of the caller must not send the script's own lookup elsewhere
mkdir -p "$WORK/decoy/scripts"
RUN_SCRIPT=scripts/backup.sh RUN_CWD="$CHECKOUT" run "$CHECKOUT/sub" CDPATH="$WORK/decoy"
check "CDPATH: the checkout is still refused" says "inside the checkout $CHECKOUT"
check "CDPATH: exit 2" [ "$rc" -eq 2 ]

d="$CHECKOUT-backups"
run "$d"
check "a sibling whose name starts like the checkout is accepted" [ "$rc" -eq 0 ]

run "" -- --check
check "default directory: named by the check" says /root/agent-tasks-backups
run "$WORK/empty-var-probe" BACKUP_DIR= -- --check
check "empty BACKUP_DIR means the default" says /root/agent-tasks-backups

if [ "$(id -u)" -ne 0 ]; then
  mkdir -m 500 "$WORK/readonly"
  run "$WORK/readonly"
  check "directory not writable: exit 2" [ "$rc" -eq 2 ]
  run "$WORK/readonly/new"
  check "directory cannot be created: exit 2" [ "$rc" -eq 2 ]
  mkdir -m 000 "$WORK/locked"
  run "$WORK/locked" -- --check
  check "directory cannot be entered: exit 2" [ "$rc" -eq 2 ]
fi

# ---- usage -----------------------------------------------------------------

while IFS='|' read -r args; do
  d="$WORK/usage"
  # shellcheck disable=SC2086
  run "$d" -- $args
  check "usage '$args': exit 2" [ "$rc" -eq 2 ]
  check "usage '$args': nothing written" [ ! -e "$d" ]
  check "usage '$args': docker not called" no_docker
done <<'ROWS'
--chek
--help
--check --check
--check extra
dump
ROWS

# ---- retention -------------------------------------------------------------

# label | today | KEEP_DAYS | the date that must stay | the date that must go
while IFS='|' read -r label today keep stays goes; do
  d="$WORK/keep_$label"
  mkdir "$d"
  seed_pair "$d" "$stays"
  seed_pair "$d" "$goes"
  TODAY="$today" run "$d" KEEP_DAYS="$keep"
  check "retention $label: exit 0" [ "$rc" -eq 0 ]
  check "retention $label: nothing but log lines" [ -z "$(grep -v " backup " <<<"$out")" ]
  check "retention $label: exactly the age limit stays, one day more goes" [ "$(names "$d")" = \
    "./db-$stays.sql ./db-$today.sql ./uploads-$stays.tgz ./uploads-$today.tgz " ]
done <<'ROWS'
default|2001-03-15||2001-03-01|2001-02-28
two|2001-03-15|2|2001-03-13|2001-03-12
leading_zero|2001-03-15|09|2001-03-06|2001-03-05
new_year|2001-01-03|5|2000-12-29|2000-12-28
leap_day|2000-03-02|2|2000-02-29|2000-02-28
century|2100-03-01|1|2100-02-28|2100-02-27
ROWS

d="$WORK/names"
mkdir "$d" "$d/db-2000-01-03.sql"
for f in notes.txt db-old.sql db-2000-01-01.sql.bak db-2000-01-01.sql.partial \
  uploads-2000-01-01.tgz.partial xdb-2000-01-01.sql db-2000-1-1.sql; do
  echo x >"$d/$f"
done
others="$(names "$d")"
seed_dump "$d" 2000-01-01    # an old dump without archive
seed_archive "$d" 2000-01-02 # an old archive without dump
seed_dump "$d" 2001-03-14    # a recent one without archive
run "$d"
check "names: exit 0" [ "$rc" -eq 0 ]
check "names: old halves go, every other name stays" [ "$(names "$d")" = "$(
  cd "$d" && { tr ' ' '\n' <<<"$others"; echo "./db-2001-03-14.sql"; echo "./db-$TODAY.sql"
    echo "./uploads-$TODAY.tgz"; } | grep . | LC_ALL=C sort | tr '\n' ' ')" ]

d="$WORK/refused_removal"
mkdir "$d"
seed_pair "$d" 2001-01-01
run "$d" FAKE_RM_FAIL=2001-01-01
check "old pair not removable: exit 1" [ "$rc" -eq 1 ]
check "old pair not removable: says so" says "the old pair of 2001-01-01 was not removed"
check "old pair not removable: the new pair is kept" \
  [ "$(names "$d")" = "./db-2001-01-01.sql ./db-$TODAY.sql ./uploads-2001-01-01.tgz ./uploads-$TODAY.tgz " ]

# the clock jumps a month forward while the dump runs: the pair just written is
# older than KEEP_DAYS, and it is the newest complete one
d="$WORK/jump"
mkdir "$d"
seed_pair "$d" 2001-03-10
seed_dump "$d" 2001-03-16 # newer, but incomplete
seed_dump "$d" 2001-03-17 # newer, but its archive is cut off
head -c 20 "$WORK/uploads.tgz" >"$d/uploads-2001-03-17.tgz"
run "$d" FAKE_CLOCK_JUMP=2001-04-20
check "clock jump: exit 0" [ "$rc" -eq 0 ]
check "clock jump: only the newest complete pair survives" \
  [ "$(names "$d")" = "./db-$TODAY.sql ./uploads-$TODAY.tgz " ]

for keep in abc -1 0 1.5 14d 1000000 ' 3'; do
  d="$WORK/invalid_keep"
  run "$d" KEEP_DAYS="$keep"
  check "KEEP_DAYS '$keep': exit 2" [ "$rc" -eq 2 ]
  check "KEEP_DAYS '$keep': nothing written" [ ! -e "$d" ]
  check "KEEP_DAYS '$keep': docker not called" no_docker
done

# ---- retention with off-host confirmations -----------------------------------
# The copy job confirms the pair of a date by creating the plain file
# offhost-YYYY-MM-DD in BACKUP_DIR once the copy is verified. From the first one
# on, a date older than KEEP_DAYS is removed only when that file names it, and
# the reason a pair stayed is said on stderr. .offhost-confirmed is the record
# the script writes itself that confirmations are in use: the file of a date
# goes with its pair, so it cannot be the only evidence.

RUN_ERR="$WORK/err.txt"

# label | today | KEEP_DAYS | old date without a confirmation | old date with
# one | confirmation of a date that has no pair | the record already there | the
# date whose removal must be named on stdout | the date named on stderr | the
# whole listing afterwards
while IFS='|' read -r label today keep unconfirmed confirmed orphan remembered removed named listing; do
  d="$WORK/offhost_$label"
  mkdir "$d"
  case "$unconfirmed" in
    '') ;;
    */dump) seed_dump "$d" "${unconfirmed%/dump}" ;;
    */archive) seed_archive "$d" "${unconfirmed%/archive}" ;;
    *) seed_pair "$d" "$unconfirmed" ;;
  esac
  if [ -n "$confirmed" ]; then
    seed_pair "$d" "$confirmed"
    seed_marker "$d" "$confirmed"
  fi
  [ -z "$orphan" ] || seed_marker "$d" "$orphan"
  [ -z "$remembered" ] || : >"$d/.offhost-confirmed"
  TODAY="$today" run "$d" KEEP_DAYS="$keep"
  check "confirmations $label: exit 0" [ "$rc" -eq 0 ]
  check "confirmations $label: exactly the files that stay" \
    [ "$(words_sorted "$(names "$d")")" = "$(words_sorted "$listing")" ]
  if [ -n "$removed" ]; then
    check "confirmations $label: the confirmed pair goes with its confirmation" \
      says "removed the pair of $removed"
  fi
  if [ -n "$named" ]; then
    check "confirmations $label: says on stderr which date it kept and why" \
      says_err "kept the pair of $named (older than $keep days): its off-host copy is not confirmed"
    check "confirmations $label: that date is not named on stdout" no_says_out1 "kept the pair of $named"
  else
    check "confirmations $label: nothing on stderr, the age rules alone decided" [ -z "$out2" ]
  fi
done <<'ROWS'
one_old_pair_not_confirmed|2001-03-15|14|2001-01-01||2001-02-01|||2001-01-01|./db-2001-01-01.sql ./db-2001-03-15.sql ./uploads-2001-01-01.tgz ./uploads-2001-03-15.tgz ./offhost-2001-02-01 ./.offhost-confirmed
one_old_pair_confirmed|2001-03-15|14||2001-01-01|||2001-01-01||./db-2001-03-15.sql ./uploads-2001-03-15.tgz ./.offhost-confirmed
recent_pair_confirmed|2001-03-15|14||2001-03-14|||||./db-2001-03-14.sql ./db-2001-03-15.sql ./uploads-2001-03-14.tgz ./uploads-2001-03-15.tgz ./offhost-2001-03-14 ./.offhost-confirmed
confirmed_goes_unconfirmed_stays|2001-03-15|14|2001-01-01|2001-02-01|||2001-02-01|2001-01-01|./db-2001-01-01.sql ./db-2001-03-15.sql ./uploads-2001-01-01.tgz ./uploads-2001-03-15.tgz ./.offhost-confirmed
only_the_record_no_confirmation_left|2001-03-15|14|2001-01-01|||yes||2001-01-01|./db-2001-01-01.sql ./db-2001-03-15.sql ./uploads-2001-01-01.tgz ./uploads-2001-03-15.tgz ./.offhost-confirmed
half_of_a_pair_not_confirmed|2001-03-15|14|2001-01-01/dump||2001-02-01|||2001-01-01|./db-2001-01-01.sql ./db-2001-03-15.sql ./uploads-2001-03-15.tgz ./offhost-2001-02-01 ./.offhost-confirmed
ROWS

# the record of a date goes with its pair, and the scheme does not end there:
# the next run has no confirmation left and still keeps an unconfirmed pair
d="$WORK/offhost_remembered"
mkdir "$d"
seed_pair "$d" 2001-01-01
seed_marker "$d" 2001-01-01
run "$d"
check "last confirmation removed with its pair: exit 0" [ "$rc" -eq 0 ]
check "last confirmation removed with its pair: the record stays, nothing else" \
  [ "$(names "$d")" = "./.offhost-confirmed ./db-$TODAY.sql ./uploads-$TODAY.tgz " ]
seed_pair "$d" 2000-12-01 # older still, and nobody ever confirmed it
run "$d"
check "run without any confirmation left: exit 0" [ "$rc" -eq 0 ]
check "run without any confirmation left: the unconfirmed pair stays" \
  [ "$(words_sorted "$(names "$d")")" = "$(words_sorted "./db-2000-12-01.sql ./db-$TODAY.sql ./uploads-2000-12-01.tgz ./uploads-$TODAY.tgz ./.offhost-confirmed")" ]
check "run without any confirmation left: says why on stderr" \
  says_err "kept the pair of 2000-12-01 (older than 14 days): its off-host copy is not confirmed"

# what is not a confirmation: the old pair of 2001-01-01 is unconfirmed and
# older than KEEP_DAYS, so it goes, and the name that stands here stays as it
# is; no record of confirmations is written in any of these rows
# label | the name | what stands under it
while IFS='|' read -r label name kind; do
  d="$WORK/offhost_kind_${label}_$kind"
  mkdir "$d"
  seed_pair "$d" 2001-01-01
  case "$kind" in
    file) : >"$d/$name" ;;
    dir) mkdir "$d/$name" ;;
    symlink) : >"$WORK/kind-target" && ln -s "$WORK/kind-target" "$d/$name" ;;
    dangling) ln -s "$WORK/kind-absent" "$d/$name" ;;
    symlink_dir) mkdir -p "$WORK/kind-dir" && ln -s "$WORK/kind-dir" "$d/$name" ;;
  esac
  run "$d"
  check "no confirmation ($label, $kind): exit 0" [ "$rc" -eq 0 ]
  check "no confirmation ($label, $kind): the unconfirmed old pair is removed and the name stays" \
    [ "$(words_sorted "$(names "$d")")" = "$(words_sorted "./db-$TODAY.sql ./uploads-$TODAY.tgz ./$name")" ]
  check "no confirmation ($label, $kind): nothing on stderr" [ -z "$out2" ]
done <<'ROWS'
exact_name|offhost-2001-01-01|dir
exact_name|offhost-2001-01-01|symlink
exact_name|offhost-2001-01-01|dangling
exact_name|offhost-2001-01-01|symlink_dir
todays_name|offhost-2001-03-15|dir
todays_name|offhost-2001-03-15|symlink
short_parts|offhost-2001-1-1|file
three_digit_year|offhost-201-01-01|file
five_digit_year|offhost-20011-01-01|file
no_dashes|offhost-20010101|file
long_date|offhost-2001-01-011|file
suffix|offhost-2001-01-01.sql|file
partial|offhost-2001-01-01.partial|file
prefixed|xoffhost-2001-01-01|file
hidden|.offhost-2001-01-01|file
ROWS

# the record cannot be written: the new pair is published all the same, no old
# pair is removed and the run fails; the next run must still know that
# confirmations are in use, also when the only one was that of today, which the
# publish takes away
# label | the date of the only confirmation | its name afterwards
while IFS='|' read -r label marked left; do
  d="$WORK/offhost_nowrite_$label"
  mkdir "$d"
  seed_pair "$d" "$TODAY"
  seed_pair "$d" 2001-01-01
  seed_marker "$d" "$marked"
  ln -s "$WORK/absent-dir/record" "$d/.offhost-confirmed"
  listing="./.offhost-confirmed ./db-2001-01-01.sql ./db-$TODAY.sql ./uploads-2001-01-01.tgz ./uploads-$TODAY.tgz ./$left"
  for nth in first second; do
    run "$d"
    check "record not writable, $label, $nth run: exit 1" [ "$rc" -eq 1 ]
    check "record not writable, $label, $nth run: names the file" says "cannot write $d/.offhost-confirmed"
    check "record not writable, $label, $nth run: the new pair is published" \
      cmp -s "$d/db-$TODAY.sql" "$WORK/dump.sql"
    check "record not writable, $label, $nth run: the old pair stays, no lock" \
      [ "$(words_sorted "$(names "$d")")" = "$(words_sorted "$listing")" ]
  done
done <<'ROWS'
old_confirmation|2001-01-01|offhost-2001-01-01
only_todays_confirmation|2001-03-15|offhost-0000-00-00
ROWS

# and when that confirmation of today cannot be taken away, nothing is published
# label | the stub setting | what stands under the other name
while IFS='|' read -r label knob kind; do
  d="$WORK/offhost_nowrite_stuck_$label"
  mkdir "$d"
  seed_pair "$d" "$TODAY"
  seed_marker "$d" "$TODAY"
  ln -s "$WORK/absent-dir/record" "$d/.offhost-confirmed"
  case "$kind" in
    dir) mkdir "$d/offhost-0000-00-00" ;;
    symlink_dir) mkdir "$WORK/spare-dir" && ln -s "$WORK/spare-dir" "$d/offhost-0000-00-00" ;;
  esac
  before="$(snapshot "$d")"
  run "$d" ${knob:+"$knob"}
  check "record not writable, confirmation stuck ($label): exit 1" [ "$rc" -eq 1 ]
  check "record not writable, confirmation stuck ($label): says which date" says "cannot remove the confirmation of $TODAY"
  check "record not writable, confirmation stuck ($label): nothing published or removed, no lock" \
    [ "$(snapshot "$d")" = "$before" ]
done <<'ROWS'
rename_fails|FAKE_MV_FAIL=offhost-0000-00-00|none
directory_there||dir
link_to_directory_there||symlink_dir
ROWS

# the first confirmation ever is that of today and the day is dumped again: the
# record has to be written before the publish takes that confirmation away, or
# the retention of this run would not know of it
d="$WORK/offhost_first_is_today"
mkdir "$d"
seed_pair "$d" "$TODAY"
seed_marker "$d" "$TODAY"
seed_pair "$d" 2001-01-01
run "$d"
check "only confirmation is of today, rerun: exit 0" [ "$rc" -eq 0 ]
check "only confirmation is of today, rerun: the unconfirmed old pair and the record are there" \
  [ "$(names "$d")" = "./.offhost-confirmed ./db-2001-01-01.sql ./db-$TODAY.sql ./uploads-2001-01-01.tgz ./uploads-$TODAY.tgz " ]

# the confirmation goes only once both files of its pair are gone
# label | the stub setting | what is said | the whole listing afterwards
while IFS='|' read -r label knob said listing; do
  d="$WORK/offhost_stuck_$label"
  mkdir "$d"
  seed_pair "$d" 2001-01-01
  seed_marker "$d" 2001-01-01
  run "$d" "$knob"
  check "removal of a confirmed pair, $label stuck: exit 1" [ "$rc" -eq 1 ]
  check "removal of a confirmed pair, $label stuck: says so" says "$said"
  check "removal of a confirmed pair, $label stuck: exactly the files that stay" \
    [ "$(words_sorted "$(names "$d")")" = "$(words_sorted "$listing")" ]
done <<'ROWS'
dump|FAKE_RM_KEEP=db-2001-01-01.sql|the old pair of 2001-01-01 was not removed|./.offhost-confirmed ./db-2001-01-01.sql ./db-2001-03-15.sql ./uploads-2001-03-15.tgz ./offhost-2001-01-01
confirmation|FAKE_RM_FAIL=offhost-2001-01-01|is removed, but not its confirmation|./.offhost-confirmed ./db-2001-03-15.sql ./uploads-2001-03-15.tgz ./offhost-2001-01-01
ROWS

# a new dump drops the confirmation of its own date before the new pair is in
# place; a confirmation of another date is left alone
d="$WORK/offhost_rerun"
mkdir "$d"
seed_pair "$d" "$TODAY"
seed_marker "$d" "$TODAY"
seed_pair "$d" 2001-01-01
seed_marker "$d" 2001-01-01
run "$d"
check "rerun of a confirmed day: exit 0" [ "$rc" -eq 0 ]
check "rerun of a confirmed day: only the new pair and the record stay" \
  [ "$(names "$d")" = "./.offhost-confirmed ./db-$TODAY.sql ./uploads-$TODAY.tgz " ]
check "rerun of a confirmed day: the new pair is the one just written" \
  cmp -s "$d/db-$TODAY.sql" "$WORK/dump.sql"

# and a confirmation that cannot be removed stops the publish: the new pair must
# never stand under a confirmation of the pair it replaces
d="$WORK/offhost_marker_stuck"
mkdir "$d"
: >"$d/.offhost-confirmed"
seed_pair "$d" "$TODAY"
seed_marker "$d" "$TODAY"
seed_pair "$d" 2001-01-01
seed_marker "$d" 2001-01-01
before="$(snapshot "$d")"
run "$d" FAKE_RM_FAIL="offhost-$TODAY"
check "old confirmation not removable: exit 1" [ "$rc" -eq 1 ]
check "old confirmation not removable: says which date" says "cannot remove the confirmation of $TODAY"
check "old confirmation not removable: nothing published, nothing removed, no lock" \
  [ "$(snapshot "$d")" = "$before" ]

RUN_ERR=""

# ---- free space before the dump --------------------------------------------

# label | BACKUP_MIN_FREE_MB | seed | pk_date (newest complete pair) | available
# (KiB, NEEDED = the run's need) | exit | df format
n=0
while IFS='|' read -r label floor seed pkdate avail expected fmt; do
  n=$((n + 1))
  d="$WORK/free_$n"
  mkdir "$d"
  case "$seed" in
    pair) seed_pair "$d" 2001-03-14 ;;
    big) seed_big_pair "$d" 2001-03-14 ;;
    # a small complete pair of an older day beside a large complete newest one:
    # the demand is twice the newest, so an implementation that measured the
    # oldest complete pair would see plenty
    big_new_small_old)
      seed_pair "$d" 2001-03-13
      seed_big_pair "$d" 2001-03-14 ;;
    # a large complete pair beside a newer incomplete one: only the complete one
    # counts, so an implementation that took the newest date whatever it holds
    # would measure the small incomplete pair instead
    big_old_small_new_incomplete)
      seed_big_pair "$d" 2001-03-13
      seed_dump "$d" 2001-03-14
      head -c 20 "$WORK/uploads.tgz" >"$d/uploads-2001-03-14.tgz" ;;
  esac
  pk="$(pair_kb_of "$d" "$pkdate")"
  needed=$((10#$floor * 1024))
  [ $((2 * pk)) -gt "$needed" ] && needed=$((2 * pk))
  case "$avail" in
    NEEDED) avail="$needed" ;;
    NEEDEDM1) avail=$((needed - 1)) ;;
  esac
  write_df "$avail" "$fmt"
  before="$(snapshot "$d")"
  run "$d" BACKUP_MIN_FREE_MB="$floor"
  check "free space $label: exit $expected" [ "$rc" -eq "$expected" ]
  if [ "$expected" = 1 ]; then
    check "free space $label: names the directory" says "not enough free space in $d"
    check "free space $label: says the needed size" says "$needed KB needed"
    check "free space $label: says the available size" says "$avail KB available"
    check "free space $label: failed runs remove no old pair" says "removes no old pair"
    check "free space $label: docker not called" no_docker
    check "free space $label: nothing added, changed or removed, no lock left" \
      [ "$(snapshot "$d")" = "$before" ]
  else
    case "$seed" in
      none) want="./db-$TODAY.sql ./uploads-$TODAY.tgz " ;;
      *) want="./db-2001-03-14.sql ./db-$TODAY.sql ./uploads-2001-03-14.tgz ./uploads-$TODAY.tgz " ;;
    esac
    check "free space $label: the run behaves as today" [ "$(names "$d")" = "$want" ]
  fi
done <<'ROWS'
no pair, floor alone, one short|1024|none||NEEDEDM1|1|
no pair, floor alone, exactly|1024|none||NEEDED|0|
small pair, floor off, one short|0|pair|2001-03-14|NEEDEDM1|1|
small pair, floor off, exactly|0|pair|2001-03-14|NEEDED|0|
no pair, floor off, no space at all|0|none||0|0|
big pair beats the floor, one short|1|big|2001-03-14|NEEDEDM1|1|
big pair beats the floor, exactly|1|big|2001-03-14|NEEDED|0|
floor above the small pair, one short of the floor|1024|pair|2001-03-14|1048575|1|
floor above the small pair, exactly the floor|1024|pair|2001-03-14|1048576|0|
largest need is the new pair, one short|0|big_new_small_old|2001-03-14|NEEDEDM1|1|
newest date incomplete, one short of the complete pair|0|big_old_small_new_incomplete|2001-03-13|NEEDEDM1|1|
floor read as decimal, exactly (08 is 8 MB)|08|none||NEEDED|0|
share name with spaces, too little|1024|none||1024|1|spaced
share name with spaces, exactly|1024|none||1048576|0|spaced
share name with percent words, one short|1024|none||1048575|1|percent
share name with percent words, exactly|1024|none||1048576|0|percent
ROWS
rm -f "$WORK/df.out"

# an empty value means the default floor
d="$WORK/free_empty"
write_df 1048575
run "$d" BACKUP_MIN_FREE_MB=
check "empty BACKUP_MIN_FREE_MB means the default floor: exit 1" [ "$rc" -eq 1 ]
check "empty BACKUP_MIN_FREE_MB means the default floor: the default need is named" says "1048576 KB needed"
rm -f "$WORK/df.out"

# a df whose output cannot be read fails the run; a message `df` itself writes is
# kept in the log, so the reason it gives is not lost
n=0
while IFS='|' read -r label dfkind vars reason; do
  n=$((n + 1))
  d="$WORK/free_df_$n"
  mkdir "$d"
  case "$dfkind" in
    header) printf '%s\n' 'Filesystem     1024-blocks     Used Available Capacity Mounted on' >"$WORK/df.out" ;;
    garbage) printf 'Filesystem Used Mounted\n/dev/x 100%% /mnt\n' >"$WORK/df.out" ;;
    empty) : >"$WORK/df.out" ;;
    fails) printf '%s\n' '/dev/x 999999999 1000 999998999 1% /mnt' >"$WORK/df.out" ;;
  esac
  before="$(snapshot "$d")"
  # shellcheck disable=SC2086
  run "$d" $vars
  check "df $label: exit 1" [ "$rc" -eq 1 ]
  check "df $label: names the directory and df" says "cannot read the free space of $d"
  [ -z "$reason" ] || check "df $label: the message of df reaches the log" says "$reason"
  check "df $label: docker not called" no_docker
  check "df $label: nothing added, changed or removed, no lock left" [ "$(snapshot "$d")" = "$before" ]
done <<'ROWS'
prints only a header|header||
prints no available number|garbage||
prints nothing|empty||
exits non-zero|fails|FAKE_DF_RC=1|
exits non-zero and says why|fails|FAKE_DF_RC=1 FAKE_DF_ERR=no_such_file_or_directory|no_such_file_or_directory
ROWS
rm -f "$WORK/df.out"

for bad in abc -1 0.5 1000000 ' 3'; do
  d="$WORK/free_bad"
  run "$d" BACKUP_MIN_FREE_MB="$bad"
  check "BACKUP_MIN_FREE_MB '$bad': exit 2" [ "$rc" -eq 2 ]
  check "BACKUP_MIN_FREE_MB '$bad': nothing written" [ ! -e "$d" ]
  check "BACKUP_MIN_FREE_MB '$bad': docker not called" no_docker
done

# ---- check mode ------------------------------------------------------------

# make_case <name>: builds $d for one row of the table below
make_case() {
  d="$WORK/check_$1"
  [ "$1" = missing ] && return
  mkdir "$d"
  case "$1" in
    empty) echo x >"$d/notes.txt" ;;
    no_archive) seed_dump "$d" 2001-03-15 ;;
    no_dump) seed_archive "$d" 2001-03-15 ;;
    cut_dump) seed_pair "$d" 2001-03-15; echo "INSERT" >"$d/db-2001-03-15.sql" ;;
    cut_archive) seed_pair "$d" 2001-03-15; head -c 20 "$WORK/uploads.tgz" >"$d/uploads-2001-03-15.tgz" ;;
    newer_broken) seed_pair "$d" 2001-03-14; seed_dump "$d" 2001-03-15 ;;
    newer_good) seed_dump "$d" 2001-03-14; seed_pair "$d" 2001-03-15 ;;
    with_markers) seed_pair "$d" 2001-03-15; seed_marker "$d" 2001-03-15
      seed_marker "$d" 2001-01-01; seed_marker "$d" 2001-01-02 ;;
    dated_*) seed_pair "$d" "${1#dated_}" ;;
    *) seed_pair "$d" 2001-03-15 ;;
  esac
  case "$1" in
    age25 | age27 | age47 | age49)
      age_file "${1#age}" "$d/db-2001-03-15.sql"
      age_file "${1#age}" "$d/uploads-2001-03-15.tgz" ;;
    old_dump) age_file 30 "$d/db-2001-03-15.sql" ;;
    old_archive) age_file 30 "$d/uploads-2001-03-15.tgz" ;;
    future) age_file -5 "$d/db-2001-03-15.sql" ;;
    ahead23) age_file -23 "$d/db-2001-03-15.sql" ;;
    ahead25) age_file -25 "$d/db-2001-03-15.sql" ;;
    far_ahead) age_file -100000 "$d/uploads-2001-03-15.tgz" ;;
  esac
}

while IFS='|' read -r case_name vars expected reason; do
  make_case "$case_name"
  if [ -d "$d" ]; then
    age_file 1000 "$d" # any file created or removed in it would move this time
    before="$(snapshot "$d") $(mtime_of "$d")"
  fi
  # shellcheck disable=SC2086
  run "$d" $vars -- --check
  check "check $case_name $vars: exit $expected" [ "$rc" -eq "$expected" ]
  check "check $case_name $vars: says '$reason'" says "$reason"
  check "check $case_name $vars: docker not called" no_docker
  if [ "$case_name" = missing ]; then
    check "check $case_name: directory not created" [ ! -e "$d" ]
  else
    check "check $case_name $vars: nothing written" [ "$(snapshot "$d") $(mtime_of "$d")" = "$before" ]
    rm -rf "$d"
  fi
done <<'ROWS'
good||0|is complete and at most 26 hours old
newer_good||0|the pair of 2001-03-15
with_markers||0|is complete and at most 26 hours old
future||0|is complete
ahead23||0|is complete
ahead25||4|db-2001-03-15.sql is more than 24 hours in the future
far_ahead||4|uploads-2001-03-15.tgz is more than 24 hours in the future
dated_2001-03-16||0|is complete
dated_2001-03-17||4|dated in the future: 2001-03-17
dated_2999-01-01||4|dated in the future: 2999-01-01
dated_2001-03-13||0|is complete
dated_2001-03-12||4|is dated 2001-03-12
dated_2001-03-12|BACKUP_MAX_AGE_HOURS=48|0|is complete
dated_2001-03-11|BACKUP_MAX_AGE_HOURS=48|4|is dated 2001-03-11
good|FAKE_DATE_FAIL=+%F|4|
good|FAKE_DATE_FAIL=+%s|4|
good|FAKE_STAT_FAIL=1|4|
missing||4|does not exist
empty||4|no backup pair
no_archive||4|uploads-2001-03-15.tgz is missing
no_dump||4|db-2001-03-15.sql is missing
cut_dump||4|no completion marker
cut_archive||4|fails gzip -t
newer_broken||4|uploads-2001-03-15.tgz is missing
age25||0|is complete
age27||4|too old
age47|BACKUP_MAX_AGE_HOURS=48|0|at most 48 hours
age49|BACKUP_MAX_AGE_HOURS=48|4|too old
age25|BACKUP_MAX_AGE_HOURS=024|4|older than 24 hours
old_dump||4|too old
old_archive||4|too old
age27|KEEP_DAYS=nonsense BACKUP_MAX_AGE_HOURS=|4|older than 26 hours
good|BACKUP_MAX_AGE_HOURS=0|2|BACKUP_MAX_AGE_HOURS
good|BACKUP_MAX_AGE_HOURS=abc|2|BACKUP_MAX_AGE_HOURS
good|BACKUP_MAX_AGE_HOURS=-1|2|BACKUP_MAX_AGE_HOURS
good|BACKUP_MAX_AGE_HOURS=1.5|2|BACKUP_MAX_AGE_HOURS
ROWS

# ---- one run at a time -----------------------------------------------------

d="$WORK/two"
: >"$WORK/hold"
(
  run "$d" FAKE_HOLD="$WORK/hold"
  echo "$rc" >"$WORK/first.rc"
) &
first=$!
for _ in $(seq 1 200); do
  [ -e "$WORK/hold.started" ] && break
  sleep 0.05
done
during="$(snapshot "$d")"
run "$d"
check "second run: exit 1" [ "$rc" -eq 1 ]
check "second run: names the lock" says "rm -r $d/.backup.lock"
check "second run: changes nothing, the first run's lock stays" [ "$(snapshot "$d")" = "$during" ]
check "second run: docker not called" no_docker
rm -f "$WORK/hold"
wait "$first"
check "first run still succeeds" [ "$(cat "$WORK/first.rc")" = 0 ]
check "first run leaves the pair and no lock" [ "$(names "$d")" = "./db-$TODAY.sql ./uploads-$TODAY.tgz " ]

echo "passed: $passed, failed: $failed"
[ "$failed" -eq 0 ]
