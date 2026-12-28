#!/usr/bin/env bash
# Backup of the production stack (docker-compose.prod.yml): a database dump and
# an uploads archive, written as a pair. See docs/ops-backups.md.
#
# Usage: scripts/backup.sh           write db-YYYY-MM-DD.sql and uploads-YYYY-MM-DD.tgz
#        scripts/backup.sh --check   verify the newest pair on this host; writes nothing
#
# Environment (all optional, empty means unset):
#   BACKUP_DIR            target directory (default /root/agent-tasks-backups);
#                         refused when it lies inside the checkout
#   KEEP_DAYS             a successful run removes pairs older than this many
#                         days (default 14, at least 1); the newest complete
#                         pair always stays; once off-host confirmations are in
#                         use (see below), only a confirmed date is removed
#   BACKUP_MIN_FREE_MB    a dump starts only when the file system of BACKUP_DIR
#                         has at least this many MB available (default 1024,
#                         at least 0): needed space is the larger of this
#                         floor and twice the newest complete pair; 0 turns
#                         the floor off, not the check against that pair
#   BACKUP_MAX_AGE_HOURS  --check only: maximum age of the newest pair (default 26)
#
# Off-host confirmations: retention itself knows nothing about off-host copies.
# The copy job (docs/ops-backups.md, "Copy both off the host") confirms the
# pair of a date by creating the plain file offhost-YYYY-MM-DD in BACKUP_DIR
# once the copy is verified. From the first such file on, retention removes a
# pair older than KEEP_DAYS only when that file names its date, says on stderr
# which dates it kept and why, and removes a date's file once both files of its
# pair are gone. The fact that confirmations are in use is remembered in the file
# .offhost-confirmed, which this script writes itself: the file of a date goes
# with its pair, so it cannot be the only evidence. A new dump removes the file
# of its own date before the new pair is in place. A name that only resembles
# offhost-YYYY-MM-DD, and such a name when it is a directory or a symbolic
# link, is no confirmation. Without any of these files retention removes old
# pairs exactly as it did before they existed. When .offhost-confirmed cannot
# be written, the new pair is still published, no old pair is removed and the
# run exits 1; a file of the new date is then renamed to offhost-0000-00-00
# instead of removed, so that the next run still sees that confirmations are in
# use.
#
# Exit codes: 0 ok; 1 the backup failed; 2 usage or setup error;
#             4 (--check only) no complete and recent enough pair.
set -euo pipefail
umask 077
unset CDPATH
# cron starts with a minimal PATH: add the usual places after what is already there
PATH="${PATH:+$PATH:}/usr/local/bin:/usr/bin:/bin"
export PATH

say() { echo "$(date '+%F %T') backup $*"; }
fail() { say "FAILED: $*" >&2; exit 1; }
refuse() { echo "backup: $*" >&2; exit 2; }

# a whole number of at least 1, at most six digits (a leading zero is decimal)
require_count() {
  case "$2" in *[!0-9]*) refuse "$1 must be a whole number of at least 1, got '$2'" ;; esac
  if [ "${#2}" -gt 6 ] || [ "$((10#$2))" -lt 1 ]; then
    refuse "$1 must be between 1 and 999999, got '$2'"
  fi
}

# a whole number of at least 0, at most six digits (the floor of the free
# space check, where 0 turns the floor off)
require_floor() {
  case "$2" in *[!0-9]*) refuse "$1 must be a whole number of at least 0, got '$2'" ;; esac
  if [ "${#2}" -gt 6 ]; then
    refuse "$1 must be between 0 and 999999, got '$2'"
  fi
}

# The two tests of completeness, used before publishing, by --check and by retention.
# pg_dump 16 can write more lines after its marker, so it need not be the last one.
dump_complete() { tail -n 10 -- "$1" 2>/dev/null | grep -x -- '-- PostgreSQL database dump complete' >/dev/null; }
archive_complete() { gzip -t -- "$1" 2>/dev/null; }

# prints why the pair of a date is not usable; silent with status 0 when it is
pair_problem() {
  local db="$dir/db-$1.sql" up="$dir/uploads-$1.tgz"
  [ -f "$db" ] || { echo "$db is missing"; return 1; }
  [ -f "$up" ] || { echo "$up is missing"; return 1; }
  dump_complete "$db" || { echo "$db has no completion marker"; return 1; }
  archive_complete "$up" || { echo "$up fails gzip -t"; return 1; }
}

# the dates that have a dump or an archive under the names written here, newest first
pair_dates() {
  local f name
  for f in "$dir"/db-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].sql \
    "$dir"/uploads-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].tgz; do
    [ -f "$f" ] || continue
    name="${f##*/}"
    name="${name#*-}"
    echo "${name%.*}"
  done | sort -r -u
}

# Does the copy job confirm the pair of this date? Only the exact name
# offhost-YYYY-MM-DD, and only as a plain file: a directory or a symbolic link
# of that name is not a confirmation, nor is any name that only resembles it
# (the caller's glob and the fixed prefix take care of the name).
is_confirmed() { # <date>
  [ -f "$dir/offhost-$1" ] && [ ! -L "$dir/offhost-$1" ]
}

# day number of a YYYY-MM-DD date: age arithmetic without GNU or BSD `date` options
day_number() {
  local y=$((10#${1:0:4})) m=$((10#${1:5:2})) d=$((10#${1:8:2}))
  if [ "$m" -le 2 ]; then
    y=$((y - 1))
    m=$((m + 12))
  fi
  echo $((365 * y + y / 4 - y / 100 + y / 400 + (153 * (m - 3) + 2) / 5 + d))
}

# size of a file in KiB, rounded up: the unit `df -Pk` counts in
kb_size() {
  local bytes
  bytes="$(wc -c <"$1")" || return 1
  echo $(( (bytes + 1023) / 1024 ))
}

# A dump must never fill the file system that holds BACKUP_DIR, so it starts
# only when that file system has at least the needed space: the larger of the
# BACKUP_MIN_FREE_MB floor and twice the newest complete pair. `df -Pk` gives
# the available KiB for the resolved directory; -P keeps one line per file
# system, so the Available column is the fourth word whatever the device name.
check_free_space() {
  local day pair_kb newest="" needed avail_kb
  pair_kb=0
  for day in $(pair_dates); do
    if pair_problem "$day" >/dev/null; then
      newest="$day"
      pair_kb=$(( $(kb_size "$dir/db-$day.sql") + $(kb_size "$dir/uploads-$day.tgz") ))
      break
    fi
  done
  needed=$((2 * pair_kb))
  if [ "$min_free_kb" -gt "$needed" ]; then
    needed="$min_free_kb"
  fi
  # -P gives one line per file system, but the device or share name and the mount
  # point can hold spaces, so the columns are not counted from the left. The
  # available size (KiB) is the field before the Capacity column: the first field
  # of the form <digits>% with three plain numbers (total, used, available) before it.
  avail_kb="$(df -Pk "$dir" | awk '{ for (i = 5; i <= NF; i++) if ($i ~ /^[0-9]+%$/ && $(i - 3) $(i - 2) $(i - 1) ~ /^[0-9]+$/) { print $(i - 1); exit } }')" \
    || fail "cannot read the free space of $dir: df failed"
  case "$avail_kb" in
    '' | *[!0-9]*) fail "cannot read the free space of $dir: df did not report an available size for it" ;;
  esac
  if [ "$avail_kb" -lt "$needed" ]; then
    fail "not enough free space in $dir: $needed KB needed (BACKUP_MIN_FREE_MB is $min_free MB, twice the newest complete pair${newest:+ of $newest} is $((2 * pair_kb)) KB), $avail_kb KB available; a failed run removes no old pair, free space yourself and run it again"
  fi
}

mode=dump
if [ "$#" -gt 0 ]; then
  if [ "$#" -ne 1 ] || [ "$1" != --check ]; then
    refuse "usage: scripts/backup.sh [--check]"
  fi
  mode=check
fi

# the checkout this script belongs to, also when it is started through a symlink
self="${BASH_SOURCE[0]}"
while [ -L "$self" ]; do
  link="$(readlink "$self")"
  case "$link" in
    /*) self="$link" ;;
    *) self="$(dirname "$self")/$link" ;;
  esac
done
repo_root="$(cd -P "$(dirname "$self")/.." && pwd -P)"

# Resolve symlinks and '..' of BACKUP_DIR, then refuse a place inside the checkout
# (an untracked file there blocks the next deploy). Everything below uses the
# resolved path.
dir="${BACKUP_DIR:-/root/agent-tasks-backups}"
case "$dir" in /*) ;; *) dir="$PWD/$dir" ;; esac
existing="$dir"
missing=""
while [ ! -d "$existing" ]; do
  if [ -e "$existing" ] || [ -L "$existing" ]; then
    refuse "BACKUP_DIR $dir: $existing is not a directory"
  fi
  missing="/${existing##*/}$missing"
  existing="${existing%/*}"
  existing="${existing:-/}"
done
case "$missing/" in
  */../*) refuse "BACKUP_DIR $dir has '..' behind a directory that does not exist; give a plain path" ;;
esac
existing="$(cd -P -- "$existing" && pwd -P)" || refuse "BACKUP_DIR $dir cannot be entered"
parent="$existing"
while :; do
  # -ef compares the directories themselves, not the spelling of their paths
  [ ! "$parent" -ef "$repo_root" ] || refuse "BACKUP_DIR $dir is inside the checkout $repo_root"
  [ "$parent" != / ] || break
  parent="${parent%/*}"
  parent="${parent:-/}"
done
dir="${existing%/}$missing"

check_backups() {
  local latest problem today age_days now file mtime
  [ -d "$dir" ] || { echo "backup --check: no backup: $dir does not exist" >&2; return 4; }
  latest="$(pair_dates)"
  latest="${latest%%$'\n'*}"
  [ -n "$latest" ] || { echo "backup --check: no backup pair in $dir" >&2; return 4; }
  problem="$(pair_problem "$latest")" \
    || { echo "backup --check: the newest pair is incomplete: $problem" >&2; return 4; }
  today="$(date +%F)" || return 4
  age_days=$(($(day_number "$today") - $(day_number "$latest")))
  # one day ahead is let through: the name carries the date of the host's time zone
  if [ "$age_days" -lt -1 ]; then
    echo "backup --check: the newest pair is dated in the future: $latest" >&2
    return 4
  fi
  # a copy made without the file times is still caught by the date in the name
  if [ $((age_days * 24)) -gt $((max_age + 24)) ]; then
    echo "backup --check: too old: the newest pair is dated $latest, the limit is $max_age hours" >&2
    return 4
  fi
  now="$(date +%s)" || return 4
  for file in "$dir/db-$latest.sql" "$dir/uploads-$latest.tgz"; do
    # GNU stat, then BSD stat
    mtime="$(stat -c %Y "$file" 2>/dev/null || stat -f %m "$file")" || return 4
    if [ $((now - mtime)) -gt $((max_age * 3600)) ]; then
      echo "backup --check: too old: $file is older than $max_age hours" >&2
      return 4
    fi
    if [ $((mtime - now)) -gt 86400 ]; then
      echo "backup --check: the file time of $file is more than 24 hours in the future" >&2
      return 4
    fi
  done
  echo "backup --check: the pair of $latest in $dir is complete and at most $max_age hours old"
}

if [ "$mode" = check ]; then
  max_age="${BACKUP_MAX_AGE_HOURS:-26}"
  require_count BACKUP_MAX_AGE_HOURS "$max_age"
  max_age=$((10#$max_age))
  status=0
  check_backups || status=$?
  exit "$status" # the check never reaches the dump below
fi

keep_days="${KEEP_DAYS:-14}"
require_count KEEP_DAYS "$keep_days"
min_free="${BACKUP_MIN_FREE_MB:-1024}"
require_floor BACKUP_MIN_FREE_MB "$min_free"
min_free_kb=$((10#$min_free * 1024))

[ -d "$dir" ] || mkdir -p -- "$dir" || refuse "cannot create BACKUP_DIR $dir"

# One run at a time. The lock directory also holds the files that are not yet
# published, so no unfinished file ever has a backup's name.
lock="$dir/.backup.lock"
if ! mkdir -- "$lock" 2>/dev/null; then
  [ -d "$lock" ] || refuse "cannot write to BACKUP_DIR $dir"
  fail "$lock exists: another backup is running, or a killed run left it. When no backup.sh is running, move any previous-* file in it back to $dir under its name without 'previous-' (not when it is the only previous-* file and $dir already has the db-* file of that date: it belongs to a replaced backup), then remove it: rm -r $lock"
fi

swapping=0
cleanup() {
  if [ "$swapping" = 1 ]; then
    # undo a half-done publish: drop what this run put in place, restore the previous files
    [ -e "$lock/db.sql" ] || rm -f -- "$db"
    [ -e "$lock/uploads.tgz" ] || rm -f -- "$up"
    [ ! -e "$lock/previous-db-$today.sql" ] || mv -- "$lock/previous-db-$today.sql" "$db" || :
    [ ! -e "$lock/previous-uploads-$today.tgz" ] || mv -- "$lock/previous-uploads-$today.tgz" "$up" || :
  fi
  rm -f -- "$lock/db.sql" "$lock/uploads.tgz"
  rmdir -- "$lock" || say "previous files are kept in $lock" >&2
}
trap cleanup EXIT

today="$(date +%F)" || fail "cannot read the date"
db="$dir/db-$today.sql"
up="$dir/uploads-$today.tgz"

check_free_space # before anything is written or read from the stack

compose() { docker compose -f "$repo_root/docker-compose.prod.yml" "$@" </dev/null; }

compose exec -T db pg_dump -U agent_tasks -d agent_tasks >"$lock/db.sql" || fail "pg_dump failed"
dump_complete "$lock/db.sql" || fail "the dump has no completion marker in its last 10 lines (empty or cut off)"

# the volume and the image are those of the stack's backend container, running or stopped
backend="$(compose ps -aq backend)" || fail "cannot look up the backend container"
backend="${backend%%$'\n'*}"
[ -n "$backend" ] || fail "the stack has no backend container to take the uploads volume from"
volume="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/uploads"}}{{.Name}}{{end}}{{end}}' "$backend")" \
  || fail "cannot inspect the backend container"
[ -n "$volume" ] || fail "the backend container has no volume at /app/uploads"
image="$(docker inspect --format '{{.Image}}' "$backend")" || fail "cannot inspect the backend container"

# A throwaway container of the backend's own image (on the host already, nothing is
# pulled) reads the volume read-only and streams the archive to this shell, so the
# umask above decides the file's mode.
docker run --rm --pull never --network none --log-driver none --user 0:0 \
  -v "$volume:/data:ro" --entrypoint tar "$image" czf - -C /data . >"$lock/uploads.tgz" \
  && tar_status=0 || tar_status=$?
# 1 is GNU tar's "a file changed while it was read": the archive is whole
[ "$tar_status" -le 1 ] || fail "tar of the uploads volume failed (exit $tar_status)"
archive_complete "$lock/uploads.tgz" || fail "the uploads archive fails gzip -t"
[ "$tar_status" -eq 0 ] || say "files changed while the uploads archive was written"

# Is the retention below governed by off-host confirmations? The file this
# script writes itself says so once it exists; otherwise the first plain
# offhost-YYYY-MM-DD file seen here starts the scheme, and the fact is written
# down at once: a later run has to know it even after that file has gone with
# its pair. A name that only resembles it is not seen by this glob; a directory
# or a symbolic link of that name is not a confirmation. When the file cannot
# be written, the new pair is published all the same, and the run fails after
# that, before the retention.
confirmed_file="$dir/.offhost-confirmed"
offhost_mode=0
record_failed=0
if [ -e "$confirmed_file" ]; then
  offhost_mode=1
else
  for f in "$dir"/offhost-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      printf '%s\n' 'off-host confirmations are in use: an old pair is removed only once offhost-<date> says its copy is verified' >"$confirmed_file" \
        || record_failed=1
      offhost_mode=1
      break
    fi
  done
fi

# Publish. A previous pair of the same day is set aside first: at no moment does
# a new dump stand beside an old archive. The new pair is on this host only, so
# the confirmation the copy job left for this date goes before the new pair is
# in place; the copy job creates it again once it has verified the new copy. A
# name of that shape which is no confirmation is left where it is. Without the
# record that file may be the only sign that confirmations are in use, so it is
# then renamed to a date no pair has instead of removed.
if is_confirmed "$today"; then
  if [ "$record_failed" = 1 ]; then
    # mv would put the file into a directory of that name, where no run finds it
    [ ! -d "$dir/offhost-0000-00-00" ] \
      && mv -f -- "$dir/offhost-$today" "$dir/offhost-0000-00-00"
  else
    rm -f -- "$dir/offhost-$today"
  fi || fail "cannot remove the confirmation of $today: the new pair of that date must not stand under a confirmation of the old one"
fi
swapping=1
[ ! -e "$db" ] || mv -- "$db" "$lock/previous-db-$today.sql" || fail "cannot set the previous dump aside"
[ ! -e "$up" ] || mv -- "$up" "$lock/previous-uploads-$today.tgz" || fail "cannot set the previous archive aside"
mv -- "$lock/db.sql" "$db" || fail "cannot publish $db"
mv -- "$lock/uploads.tgz" "$up" || fail "cannot publish $up"
swapping=0
rm -f -- "$lock/previous-db-$today.sql" "$lock/previous-uploads-$today.tgz"
say "wrote $db and $up"
[ "$record_failed" = 0 ] \
  || fail "the backup is written, but cannot write $confirmed_file, so no old pair was removed: make it writable and run the script again"

# Retention, only now that this run succeeded. The newest complete pair stays
# whatever its age (a clock that jumped must not remove the last good backup).
# Once confirmations are in use, a date older than KEEP_DAYS whose copy is not
# confirmed stays too, and the reason is said on stderr: the copy job is broken
# or missing, and the pairs pile up until the free space check stops new dumps.
now_day="$(day_number "$(date +%F)")"
newest_complete=""
for day in $(pair_dates); do
  if [ -z "$newest_complete" ] && pair_problem "$day" >/dev/null; then
    newest_complete="$day"
  elif [ $((now_day - $(day_number "$day"))) -gt "$keep_days" ]; then
    if [ "$offhost_mode" = 1 ] && ! is_confirmed "$day"; then
      say "kept the pair of $day (older than $keep_days days): its off-host copy is not confirmed; create $dir/offhost-$day once the copy is verified" >&2
      continue
    fi
    rm -f -- "$dir/db-$day.sql" "$dir/uploads-$day.tgz" \
      || fail "the backup is written, but the old pair of $day was not removed"
    # only after both files: what is left of a pair stays confirmed
    if is_confirmed "$day"; then
      rm -f -- "$dir/offhost-$day" \
        || fail "the backup is written and the old pair of $day is removed, but not its confirmation $dir/offhost-$day"
    fi
    say "removed the pair of $day (older than $keep_days days)"
  fi
done
