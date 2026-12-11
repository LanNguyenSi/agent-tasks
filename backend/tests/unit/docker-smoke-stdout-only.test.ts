// Guard: the two compared values of tools/backend-docker-smoke.sh hold stdout
// only.
//
// The smoke asks the migrate image for its uid (`docker run --entrypoint id
// <image> -u`) and asks a probe container whether its fetch was rejected, then
// compares both answers: `is_root_uid "${migrate_uid}"` and
// `[ "${probe_out}" = "PROBE_REJECTED" ]`. While these commands ran with
// `2>&1` inside the substitution, anything Docker or Node wrote to stderr
// (a daemon warning on a healthy run included) became part of the compared
// value: the uid check read it as "unreadable" and failed, and the probe
// comparison no longer matched, so the run failed for a reason that has
// nothing to do with the image. The stderr of both commands must stay out of
// the values and must still reach the output of a failing run (the command
// inherits the script's stderr).
//
// The script is driven through its real entry with a stub `docker` first on
// PATH that answers the calls up to the two checks and then refuses the
// offline migrate start, so every case ends at a known point. What a case
// asserts is the script's own output and exit code.
//
// Regression no existing test catches: prod-images-non-root.test.ts parses the
// Dockerfiles and never runs the script, and no test covers its gates at all,
// so a re-added `2>&1` (or any other stderr leak into a compared value) was
// invisible.
//
// Run: npx vitest run tests/unit/docker-smoke-stdout-only.test.ts from backend/
// (also part of `npm run test --workspace=backend`). Docker itself is never
// called: the stub shadows it.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SMOKE = path.join(REPO_ROOT, "tools", "backend-docker-smoke.sh");

const STUB = `#!/usr/bin/env bash
# Stub docker for tools/backend-docker-smoke.sh: answers exactly the calls the
# script makes on its way to the migrate-uid check and the egress probe, then
# refuses the offline migrate start so the run stops at a known point.
# Every answer is configurable through STUB_* so one stub serves the table.
if [ "$1" = "compose" ]; then
  shift
  while [ "$1" = "--env-file" ] || [ "$1" = "-f" ] || [ "$1" = "-p" ]; do shift 2; done
  sub="$1"
  case "$sub" in
    ps)
      svc="\${@: -1}"
      case "$svc" in
        migrate) echo "cid-migrate" ;;
        db) echo "cid-db" ;;
        *) echo "cid-other" ;;
      esac ;;
    *) exit 0 ;;
  esac
  exit 0
fi
case "$1" in
  inspect)
    fmt="$3"; cid="$4"
    case "$cid" in
      cid-migrate)
        case "$fmt" in
          *Status*) echo "exited" ;;
          *ExitCode*) echo "0" ;;
          *Image*) echo "img-migrate" ;;
          *) echo "{}" ;;
        esac ;;
      cid-db) case "$fmt" in *Image*) echo "img-db" ;; *) echo "{}" ;; esac ;;
      *) echo "{}" ;;
    esac ;;
  network | rm | rmi | logs) exit 0 ;;
  exec) exit 0 ;;
  run)
    entry=""
    detached=0
    last=""
    for a in "$@"; do
      last="$a"
      [ "$a" = "-d" ] && detached=1
      if [ "$a" = "--entrypoint" ]; then entry="next"; continue; fi
      [ "$entry" = "next" ] && entry="$a"
    done
    if [ "$entry" = "id" ]; then
      [ -n "\${STUB_UID_ERR:-}" ] && printf '%s\\n' "$STUB_UID_ERR" >&2
      [ -n "\${STUB_UID_OUT:-}" ] && printf '%s\\n' "$STUB_UID_OUT"
      exit "\${STUB_UID_RC:-0}"
    fi
    if [ "$entry" = "node" ]; then
      [ -n "\${STUB_PROBE_ERR:-}" ] && printf '%s\\n' "$STUB_PROBE_ERR" >&2
      [ -n "\${STUB_PROBE_OUT:-}" ] && printf '%s\\n' "$STUB_PROBE_OUT"
      exit "\${STUB_PROBE_RC:-0}"
    fi
    if [ "$detached" = "1" ]; then
      # the throwaway Postgres starts; the offline migrate run does not, which
      # is where every case of the table stops
      echo "cid-offline"
      [ "$last" = "img-migrate" ] && exit "\${STUB_OFFLINE_RC:-1}"
      exit 0
    fi
    exit 0 ;;
  *) exit 0 ;;
esac
`;

let dir: string | null = null;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function runSmoke(env: Record<string, string>): { status: number | null; out: string; err: string } {
  dir = mkdtempSync(path.join(tmpdir(), "smoke-stub-"));
  const bin = path.join(dir, "docker");
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  const res = spawnSync("bash", [SMOKE], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      POLL_INTERVAL_SECS: "0",
      MIGRATE_TIMEOUT_SECS: "15",
      READY_TIMEOUT_SECS: "15",
      HEALTH_TIMEOUT_SECS: "15",
      // The uid gate runs before the probe gate, so the probe cases need a
      // passing uid; the uid cases override it. The same defaults let a case
      // of one gate pass the other gate.
      STUB_UID_OUT: "1000",
      STUB_PROBE_OUT: "PROBE_REJECTED",
      ...env,
    },
  });
  const out = res.stdout ?? "";
  const err = res.stderr ?? "";
  return { status: res.status, out: `${out}${err}`, err };
}

// Every case ends the same way at the stub's refusal to start the offline
// migrate container, except where the gate under test stops the run first.
const STOPPED_LATER = "could not start the migrate image for the offline run";

interface SmokeCase {
  name: string;
  env: Record<string, string>;
  // substrings the run must print (stdout and stderr together)
  want: string[];
  // substrings it must not print at all
  notWant: string[];
  // substrings that must reach stderr: noise the run no longer compares but
  // still shows when it fails
  stderrWant: string[];
}

describe.each<SmokeCase>([
  {
    name: "a uid on stdout with a daemon warning on stderr passes the non-root check",
    env: { STUB_UID_OUT: "1000", STUB_UID_ERR: "WARNING: overlay: quota unsupported" },
    want: ["migrate image runs as uid 1000 (not root)", STOPPED_LATER],
    notWant: ["root or unreadable"],
    stderrWant: ["WARNING: overlay: quota unsupported"],
  },
  {
    name: "an empty uid still fails although the command succeeded",
    env: { STUB_UID_OUT: "" },
    want: ["the migrate image runs as uid '' (root or unreadable)"],
    notWant: ["migrate image runs as uid 1000"],
    stderrWant: [],
  },
  {
    name: "uid 0 fails",
    env: { STUB_UID_OUT: "0" },
    want: ["the migrate image runs as uid '0' (root or unreadable)"],
    notWant: ["migrate image runs as uid 1000"],
    stderrWant: [],
  },
  {
    name: "a uid read that fails still shows what the command said",
    env: { STUB_UID_OUT: "", STUB_UID_ERR: "docker: Error response from daemon.", STUB_UID_RC: "1" },
    want: ["could not read the uid of the migrate image", "docker: Error response from daemon."],
    notWant: ["migrate image runs as uid 1000"],
    stderrWant: ["docker: Error response from daemon."],
  },
  {
    name: "the probe verdict on stdout is compared without the noise on stderr",
    env: { STUB_PROBE_OUT: "PROBE_REJECTED", STUB_PROBE_ERR: "ExperimentalWarning: fetch is experimental" },
    want: [STOPPED_LATER],
    notWant: ["offline network is not proven"],
    stderrWant: ["ExperimentalWarning: fetch is experimental"],
  },
  {
    name: "a probe that reports anything else still fails the gate",
    env: { STUB_PROBE_OUT: "PROBE_TIMEOUT" },
    want: ["offline network is not proven to be cut off (probe said 'PROBE_TIMEOUT')"],
    notWant: [STOPPED_LATER],
    stderrWant: [],
  },
  {
    name: "a probe container that cannot run still shows its stderr",
    env: { STUB_PROBE_ERR: "node: internal/modules/cjs failure", STUB_PROBE_RC: "1" },
    want: ["the egress probe container did not run", "node: internal/modules/cjs failure"],
    notWant: [STOPPED_LATER],
    stderrWant: ["node: internal/modules/cjs failure"],
  },
])("backend-docker-smoke.sh: $name", (c) => {
  it("reaches the expected verdict", () => {
    const { status, out, err } = runSmoke(c.env);
    expect(status).toBe(1);
    for (const want of c.want) expect(out).toContain(want);
    for (const absent of c.notWant) expect(out).not.toContain(absent);
    for (const want of c.stderrWant) expect(err).toContain(want);
  });
});
