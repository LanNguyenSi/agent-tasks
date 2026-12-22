// Guard: the three compared values of tools/backend-docker-smoke.sh hold stdout
// only.
//
// The smoke asks the migrate image and the backend container for their uid and
// asks a probe container whether its fetch was rejected, then compares the
// answers: `is_root_uid "${migrate_uid}"`, `is_root_uid "${backend_uid}"` and
// `[ "${probe_out}" = "PROBE_REJECTED" ]`. While these commands ran with
// `2>&1` inside the substitution, anything Docker or Node wrote to stderr
// (a daemon warning on a healthy run included) became part of the compared
// value: the uid check read it as "unreadable" and failed, and the probe
// comparison no longer matched, so the run failed for a reason that has
// nothing to do with the image. The stderr of these commands must stay out of
// the values and must still reach the output of a failing run (the command
// inherits the script's stderr).
//
// The script is driven through its real entry with a stub `docker` first on
// PATH. The migrate-uid and probe cases end where the stub refuses the offline
// migrate start; the backend-uid cases run on through the backend checks. What
// a case asserts is the script's own output and exit code.
// The same table also guards the npm-cache step at the end of the script: it
// must fail on a cache under /root/.npm in any layer and on an image whose
// layers it cannot read, judged from the archive the stub's `docker save` sends.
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
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SMOKE = path.join(REPO_ROOT, "tools", "backend-docker-smoke.sh");

const STUB = `#!/usr/bin/env bash
# Stub docker for tools/backend-docker-smoke.sh: answers exactly the calls the
# script makes. By default it refuses the offline migrate start, so a run stops
# at a known point after the migrate uid and the egress probe; STUB_OFFLINE_RC=0
# lets the run go on through the backend checks to the end.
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
        backend) echo "cid-backend" ;;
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
      cid-migrate | *-offline-migrate)
        case "$fmt" in
          *Status*) echo "exited" ;;
          *ExitCode*) echo "0" ;;
          *Image*) echo "img-migrate" ;;
          *) echo "{}" ;;
        esac ;;
      cid-db) case "$fmt" in *Image*) echo "img-db" ;; *) echo "{}" ;; esac ;;
      cid-backend)
        case "$fmt" in
          *Image*) echo "\${STUB_BACKEND_IMAGE-img-backend}" ;;
          *Networks*) echo "" ;;
          *traefik.enable*) echo "false" ;;
          *Health.Status*) echo "healthy" ;;
          *Healthcheck*) echo "yes" ;;
          *Running*) echo "true" ;;
          *RestartCount*) echo "0" ;;
          *) echo "{}" ;;
        esac ;;
      *) echo "{}" ;;
    esac ;;
  network | rm | rmi | logs) exit 0 ;;
  save)
    [ "$2" = "img-backend" ] || { echo "stub: save of unexpected image '$2'" >&2; exit 1; }
    cat "$STUB_SAVE_FILE"
    [ -n "\${STUB_SAVE_ERR:-}" ] && printf '%s\\n' "$STUB_SAVE_ERR" >&2
    exit "\${STUB_SAVE_RC:-0}" ;;
  exec)
    if [ "$2" = "cid-backend" ] && [ "$3" = "id" ]; then
      [ -n "\${STUB_BACKEND_UID_ERR:-}" ] && printf '%s\\n' "$STUB_BACKEND_UID_ERR" >&2
      [ -n "\${STUB_BACKEND_UID_OUT:-}" ] && printf '%s\\n' "$STUB_BACKEND_UID_OUT"
      exit "\${STUB_BACKEND_UID_RC:-0}"
    fi
    if [ "$2" = "cid-backend" ] && [ "$3" = "node" ]; then
      echo '200 {"status":"ok","checks":{"database":{"status":"ok"}}}'
    fi
    exit 0 ;;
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

// A plain ustar archive of regular files, enough for the layers and for the
// outer `docker save` archive that holds them.
function tar(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\u000000", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

// The shape of `docker save`: manifest.json names the layer blobs, bottom
// layer first; the config blob beside them is not a tar.
function imageArchive(...layers: Buffer[]): Buffer {
  const names = layers.map((_, i) => `blobs/sha256/layer${i + 1}`);
  return tar({
    ...Object.fromEntries(names.map((name, i) => [name, layers[i]!])),
    "blobs/sha256/config": "{}",
    "manifest.json": JSON.stringify([{ Config: "blobs/sha256/config", Layers: names }]),
  });
}

const CLEAN_LAYER = tar({ "app/backend/index.js": "" });
// Compressed and with `./` names, the other form a layer can have.
const CACHE_LAYER = gzipSync(tar({ "./root/.npm/_cacache/index": "x" }));

let dir: string | null = null;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function runSmoke(
  env: Record<string, string>,
  archive: Buffer = imageArchive(CLEAN_LAYER, CLEAN_LAYER),
): { status: number | null; out: string; err: string } {
  dir = mkdtempSync(path.join(tmpdir(), "smoke-stub-"));
  const bin = path.join(dir, "docker");
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  const saveFile = path.join(dir, "image.tar");
  writeFileSync(saveFile, archive);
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
      STUB_BACKEND_UID_OUT: "1000",
      STUB_SAVE_FILE: saveFile,
      ...env,
    },
  });
  const out = res.stdout ?? "";
  const err = res.stderr ?? "";
  return { status: res.status, out: `${out}${err}`, err };
}

// Where the migrate-uid and probe cases end unless the gate under test stops the
// run first: the stub's refusal to start the offline migrate container.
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
  // exit code of the run; 1 unless the case runs through to the end
  status?: number;
  // what `docker save` sends; two layers without a cache unless set
  archive?: Buffer;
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
  {
    name: "a backend uid on stdout with a daemon warning on stderr passes the run",
    env: { STUB_OFFLINE_RC: "0", STUB_BACKEND_UID_ERR: "WARNING: overlay: quota unsupported" },
    want: ["backend runs as uid 1000 (not root)", "backend image holds no /root/.npm in any layer", "PASS: "],
    notWant: ["the backend container runs as uid"],
    stderrWant: ["WARNING: overlay: quota unsupported"],
    status: 0,
  },
  {
    name: "an empty backend uid still fails although the command succeeded",
    env: { STUB_OFFLINE_RC: "0", STUB_BACKEND_UID_OUT: "" },
    want: ["the backend container runs as uid "],
    notWant: ["PASS: "],
    stderrWant: [],
  },
  {
    name: "a backend uid read that fails still shows what the command said",
    env: { STUB_OFFLINE_RC: "0", STUB_BACKEND_UID_OUT: "", STUB_BACKEND_UID_ERR: "Error response from daemon.", STUB_BACKEND_UID_RC: "1" },
    want: ["could not read the uid of the backend container"],
    notWant: ["PASS: "],
    stderrWant: ["Error response from daemon."],
  },
  {
    name: "an npm cache only in a lower layer fails and names the layer",
    env: { STUB_OFFLINE_RC: "0" },
    archive: imageArchive(CACHE_LAYER, CLEAN_LAYER),
    want: ["the backend image holds an npm cache under /root/.npm (layer 1 of 2: 1 entries under root/.npm)"],
    notWant: ["PASS: "],
    stderrWant: [],
  },
  {
    name: "an image archive that names no layers fails",
    env: { STUB_OFFLINE_RC: "0" },
    archive: imageArchive(),
    want: ["the image archive names no layers", "could not read the layers of the backend image to look for /root/.npm"],
    notWant: ["PASS: "],
    stderrWant: ["the image archive names no layers"],
  },
  {
    name: "a layer that is not readable as tar fails",
    env: { STUB_OFFLINE_RC: "0" },
    archive: imageArchive(Buffer.from("not a tar"), CLEAN_LAYER),
    want: ["layers not readable as tar: blobs/sha256/layer1", "could not read the layers of the backend image to look for /root/.npm"],
    notWant: ["PASS: "],
    stderrWant: ["layers not readable as tar"],
  },
  {
    name: "a docker save that fails after a complete archive still fails",
    env: { STUB_OFFLINE_RC: "0", STUB_SAVE_RC: "1", STUB_SAVE_ERR: "Error response from daemon: save failed." },
    want: ["could not read the layers of the backend image to look for /root/.npm (status 1)"],
    notWant: ["PASS: "],
    stderrWant: ["Error response from daemon: save failed."],
  },
  {
    name: "a backend container without a resolvable image fails",
    env: { STUB_OFFLINE_RC: "0", STUB_BACKEND_IMAGE: "" },
    want: ["could not resolve the image of the backend container"],
    notWant: ["PASS: "],
    stderrWant: [],
  },
])("backend-docker-smoke.sh: $name", (c) => {
  it("reaches the expected verdict", () => {
    const { status, out, err } = runSmoke(c.env, c.archive);
    expect(status).toBe(c.status ?? 1);
    for (const want of c.want) expect(out).toContain(want);
    for (const absent of c.notWant) expect(out).not.toContain(absent);
    for (const want of c.stderrWant) expect(err).toContain(want);
  });
});
