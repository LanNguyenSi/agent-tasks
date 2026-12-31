/**
 * The setup file that keeps tests off foreign hosts (tests/setup/network-guard.ts),
 * checked through vitest itself: the fixtures run once under the real config and
 * each row says what that run has to report. A new file, since a test that the
 * guard fails can only be observed from a run outside it.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface Report {
  testResults: Array<{
    name: string;
    status: string;
    message: string;
    assertionResults: Array<{ fullName: string; status: string; failureMessages: string[] }>;
  }>;
}

const backend = fileURLToPath(new URL("../..", import.meta.url));
const directory = mkdtempSync(join(tmpdir(), "network-guard-"));
let report: Report;

/** One vitest run over the fixtures, in its own process group so that a hang is ended whole. */
async function runFixtures(): Promise<Report> {
  const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  const output = join(directory, "report.json");
  const child = spawn(process.execPath, [vitest, "run", "--root", ".", "--config", "tests/fixtures/network-guard/vitest.config.ts", "--reporter=json", `--outputFile=${output}`], {
    cwd: backend,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://user:password@DB.guard.invalid:5432/guard_test",
      GROUNDING_TEST_DATABASE_URL: "postgresql://user:password@grounding.guard.invalid:5432/guard_test",
      REDIS_URL: "redis://[2001:db8::5]:6379",
    },
  });
  const timer = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 90_000);
  await new Promise((done, fail) => child.once("close", done).once("error", fail));
  clearTimeout(timer);
  return JSON.parse(readFileSync(output, "utf8")) as Report;
}

beforeAll(async () => {
  report = await runFixtures();
}, 120_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const file = (name: string) => report.testResults.find((result) => result.name.endsWith(name))!;

describe("the test network guard", () => {
  it.each([
    "allowed a loopback address",
    "allowed the IPv6 loopback address",
    "allowed an IPv4-mapped loopback address",
    "allowed the name localhost, through fetch",
    "allowed a foreign-looking name that resolves to loopback",
    "allowed a unix socket",
    "allowed a lookup of the caller's own that fails",
    "allowed the configured IPv6 address",
    "allowed the configured host db.GUARD.invalid",
    "allowed the configured host grounding.guard.invalid",
  ])("lets this pass: %s", (name) => {
    const result = file("connections.fixture.ts").assertionResults.find((test) => test.fullName === name);
    expect(result).toMatchObject({ status: "passed", failureMessages: [] });
  });

  it.each([
    ["a foreign IPv4 address", "192.0.2.1:80"],
    ["a foreign IPv6 address", "2001:db8::1:80"],
    ["a foreign address given as port and host", "192.0.2.2:80"],
    ["a foreign address through fetch", "192.0.2.3:80"],
    ["a foreign address through https", "192.0.2.4:443"],
    ["a name the system resolver answers with a foreign address, through fetch", "api.guard.test:80 (192.0.2.5)"],
    ["a name the system resolver does not find", "missing.guard.test:80"],
    ["a name with a foreign address among loopback ones", "mixed.guard.test:80 (192.0.2.6)"],
    ["a foreign address while the timers are faked", "192.0.2.7:80"],
  ])("fails a test that swallows the error of %s", (name, target) => {
    const result = file("connections.fixture.ts").assertionResults.find((test) => test.fullName === `refused ${name}`)!;
    expect(result.status).toBe("failed");
    // The one failure is the guard's: the test's own expectation held.
    expect(result.failureMessages.map((message) => message.split("\n")[0])).toEqual([`Error: the test network guard refused a connection to: ${target}`]);
  });

  it("fails a file whose connection was tried outside every test", () => {
    const result = file("after-all.fixture.ts");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("the test network guard refused a connection to: 192.0.2.8:80");
  });
});
