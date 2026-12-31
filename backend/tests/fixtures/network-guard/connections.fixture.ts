// Run by tests/unit/network-guard.test.ts, which says for each test here whether
// the setup file must let it pass or must fail it. Foreign targets are reserved
// documentation addresses, so nothing reaches a real host.
import dns, { type LookupAddress } from "node:dns";
import { rmSync } from "node:fs";
import { get } from "node:https";
import net, { type AddressInfo, type NetConnectOpts, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const REFUSED = /refused by the test network guard/;
const servers: Server[] = [];
const unixPath = join(tmpdir(), `guard-${process.pid}.sock`);

async function listen(where: { host: string } | { path: string }): Promise<number> {
  const server = net.createServer((socket) => socket.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"));
  servers.push(server);
  await new Promise<void>((done) => server.listen("path" in where ? where : { ...where, port: 0 }, done));
  return "path" in where ? 0 : (server.address() as AddressInfo).port;
}

/** "connected", or the message of the error the caller of `connect` gets. */
function outcome(socket: Socket): Promise<string> {
  return new Promise((done) => {
    const finish = (result: string) => {
      socket.destroy();
      done(result);
    };
    socket.once("connect", () => finish("connected"));
    socket.once("error", (error) => finish(error.message));
    socket.setTimeout(2000, () => finish("timed out"));
  });
}

const open = (options: NetConnectOpts) => outcome(net.connect(options));

function answers(...addresses: string[]): net.LookupFunction {
  return (_name, options, done) => {
    const records: LookupAddress[] = addresses.map((address) => ({ address, family: net.isIP(address) }));
    setImmediate(() => (options.all ? (done as (e: null, a: LookupAddress[]) => void)(null, records) : done(null, records[0]!.address, records[0]!.family)));
  };
}

/** A stand-in for the system resolver, so no query leaves the machine. */
function systemResolver(answer: (done: (...args: unknown[]) => void, all: boolean) => void): void {
  vi.spyOn(dns, "lookup").mockImplementation(((_name: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => {
    setImmediate(() => answer(done, options.all === true));
  }) as unknown as typeof dns.lookup);
}

const failureOf = (request: Promise<Response>) =>
  request.then(() => "answered", (error: Error) => (error.cause as Error | undefined)?.message ?? error.message);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  rmSync(unixPath, { force: true });
});

describe("allowed", () => {
  let port: number;
  beforeAll(async () => {
    port = await listen({ host: "127.0.0.1" });
  });

  it("a loopback address", async () => {
    expect(await open({ host: "127.0.0.1", port })).toBe("connected");
  });
  it("the IPv6 loopback address", async () => {
    expect(await open({ host: "::1", port: await listen({ host: "::1" }) })).toBe("connected");
  });
  it("an IPv4-mapped loopback address", async () => {
    expect(await open({ host: "::ffff:127.0.0.1", port })).toBe("connected");
  });
  it("the name localhost, through fetch", async () => {
    expect((await fetch(`http://localhost:${port}/`)).status).toBe(204);
  });
  it("a foreign-looking name that resolves to loopback", async () => {
    expect(await open({ host: "service.guard.test", port, autoSelectFamily: false, lookup: answers("127.0.0.1") })).toBe("connected");
  });
  it("a unix socket", async () => {
    await listen({ path: unixPath });
    expect(await open({ path: unixPath })).toBe("connected");
    expect(await outcome(new net.Socket().connect(unixPath))).toBe("connected");
  });
  it("a lookup of the caller's own that fails", async () => {
    const lookup: net.LookupFunction = (_name, _options, done) => void setImmediate(() => done(new Error("no such service"), "", 4));
    expect(await open({ host: "service.guard.test", port, autoSelectFamily: false, lookup })).toBe("no such service");
  });
  // Stopped at the bind, which fails for an address that is not this machine's:
  // nothing is sent.
  it("the configured IPv6 address", async () => {
    expect(await open({ host: "2001:db8::5", port: 1, localAddress: "2001:db8::99" })).not.toMatch(REFUSED);
  });
  // Stopped at the lookup: a configured host is let through to a real connect.
  // The first is written in another case in its URL, and in another one here.
  it.each(["db.GUARD.invalid", "grounding.guard.invalid"])("the configured host %s", async (host) => {
    const socket = net.connect({ host, port: 1, autoSelectFamily: false, lookup: answers("192.0.2.9") });
    const lookupError = await new Promise((done) => socket.once("lookup", (error) => {
      socket.destroy();
      done(error);
    }));
    expect(lookupError).toBeNull();
  });
});

// Each test swallows the error; the setup file has to fail it anyway.
describe("refused", () => {
  it("a foreign IPv4 address", async () => {
    expect(await open({ host: "192.0.2.1", port: 80 })).toMatch(REFUSED);
  });
  it("a foreign IPv6 address", async () => {
    expect(await open({ host: "2001:db8::1", port: 80 })).toMatch(REFUSED);
  });
  it("a foreign address given as port and host", async () => {
    expect(await outcome(new net.Socket().connect(80, "192.0.2.2"))).toMatch(REFUSED);
  });
  it("a foreign address through fetch", async () => {
    expect(await failureOf(fetch("http://192.0.2.3/", { signal: AbortSignal.timeout(2000) }))).toMatch(REFUSED);
  });
  it("a foreign address through https", async () => {
    const message = await new Promise((done) => {
      const request = get({ host: "192.0.2.4", timeout: 2000 }, () => done("answered"));
      request.once("error", (error) => done(error.message));
      request.once("timeout", () => request.destroy(new Error("timed out")));
    });
    expect(message).toMatch(REFUSED);
  });
  it("a name the system resolver answers with a foreign address, through fetch", async () => {
    systemResolver((done, all) => (all ? done(null, [{ address: "192.0.2.5", family: 4 }]) : done(null, "192.0.2.5", 4)));
    expect(await failureOf(fetch("http://api.guard.test/", { signal: AbortSignal.timeout(2000) }))).toMatch(REFUSED);
  });
  it("a name the system resolver does not find", async () => {
    systemResolver((done) => done(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })));
    expect(await open({ host: "missing.guard.test", port: 80 })).toMatch(/ENOTFOUND/);
  });
  it("a name with a foreign address among loopback ones", async () => {
    expect(await open({ host: "mixed.guard.test", port: 80, autoSelectFamily: true, lookup: answers("127.0.0.1", "192.0.2.6") })).toMatch(REFUSED);
  });
  it("a foreign address while the timers are faked", async () => {
    vi.useFakeTimers();
    const socket = net.connect({ host: "192.0.2.7", port: 80 });
    expect(await new Promise((done) => socket.once("error", (error) => done(error.message)))).toMatch(REFUSED);
  });
});
