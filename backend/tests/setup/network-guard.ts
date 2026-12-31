/**
 * Vitest setup file (see vitest.config.ts): a test that tries to open a
 * connection to a foreign host fails.
 *
 * The TCP and TLS clients of the test process (fetch, http, https, ioredis)
 * connect through `net.Socket.prototype.connect`, which is replaced here.
 * Allowed: unix sockets, loopback addresses, and the hosts that DATABASE_URL,
 * GROUNDING_TEST_DATABASE_URL and REDIS_URL named when the test file started.
 * A host name is judged by the addresses it resolves to. Everything else gets a
 * connection error, and the attempt is recorded, so that the test fails also
 * when the code under test swallows that error.
 *
 * Outside the guard: the Prisma engine, spawned programs (the prisma CLI, git),
 * threads and processes a test starts, UDP, and DNS queries themselves (a
 * foreign name is resolved before it is refused).
 *
 * Refused, but failing no test: an attempt recorded after the last hook of its
 * file (a name still resolving then); one swallowed at module level in a file
 * whose tests are all skipped, where no hook runs; and one swallowed inside an
 * `it.fails` test, which takes the guard's failure for the expected one.
 */
import dns from "node:dns";
import { BlockList, Socket, isIP, type LookupFunction } from "node:net";
import { afterAll, afterEach } from "vitest";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function isLoopback(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && loopback.check(address, family === 6 ? "ipv6" : "ipv4");
}

function configuredHosts(env: NodeJS.ProcessEnv): Set<string> {
  const hosts = new Set<string>();
  for (const url of [env.DATABASE_URL, env.GROUNDING_TEST_DATABASE_URL, env.REDIS_URL]) {
    if (!url || !URL.canParse(url)) continue;
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host) hosts.add(host);
  }
  return hosts;
}

type ConnectOptions = { path?: unknown; host?: unknown; port?: unknown; lookup?: LookupFunction };

/** The options and callback of a `connect` call; null for a unix socket path. */
function connectArguments(args: unknown[]): [ConnectOptions, unknown] | null {
  const [first, second] = args;
  // net.connect hands its arguments over already normalized.
  if (Array.isArray(first)) return [first[0] as ConnectOptions, first[1]];
  if (typeof first === "object" && first !== null) return [first as ConnectOptions, second];
  if (typeof first === "string" && !(Number(first) >= 0)) return null;
  const last = args[args.length - 1];
  return [{ port: first, host: typeof second === "string" ? second : undefined }, typeof last === "function" ? last : undefined];
}

function install(refused: string[]): void {
  const allowed = configuredHosts(process.env);
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  // Kept from before any test fakes the timers.
  const defer = setImmediate;

  const guarded = function (this: Socket, ...args: unknown[]): Socket {
    const parsed = connectArguments(args);
    if (!parsed) return connect.apply(this, args);
    const [options, callback] = parsed;
    const host = options.host || "localhost";
    // A host that is no string is left to Node, which rejects it.
    if (options.path || typeof host !== "string" || allowed.has(host.toLowerCase())) return connect.apply(this, args);

    const refuse = (address: string): Error => {
      const target = `${host}:${String(options.port)}${address && address !== host ? ` (${address})` : ""}`;
      refused.push(target);
      return new Error(`connection to ${target} refused by the test network guard`);
    };

    if (isIP(host)) {
      if (isLoopback(host)) return connect.apply(this, args);
      const error = refuse(host);
      // Node connects an address without a lookup. A name whose lookup fails
      // takes Node's own error path, so the caller sees a failed connection.
      const lookup: LookupFunction = (_name, _options, done) => void defer(() => done(error, "", 4));
      return connect.apply(this, [{ ...options, host: "refused.invalid", lookup }, callback]);
    }

    const resolve = options.lookup ?? (dns.lookup as LookupFunction);
    const lookup: LookupFunction = (name, lookupOptions, done) =>
      resolve(name, lookupOptions, (error, address, family) => {
        if (error) {
          // The system resolver found nothing for a foreign name: still an
          // attempt. A lookup of the caller's own may fail on purpose.
          if (!options.lookup) refuse("");
          return done(error, address, family);
        }
        const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
        const foreign = addresses.find((entry) => !isLoopback(entry));
        if (foreign === undefined) return done(null, address, family);
        done(refuse(foreign), "", 4);
      });
    return connect.apply(this, [{ ...options, lookup }, callback]);
  };
  Socket.prototype.connect = guarded as typeof Socket.prototype.connect;
}

// One patch and one list per process, also when this file is evaluated again.
const shared = globalThis as typeof globalThis & { testNetworkGuard?: string[] };
if (!shared.testNetworkGuard) {
  shared.testNetworkGuard = [];
  install(shared.testNetworkGuard);
}
const refused = shared.testNetworkGuard;

function failOnRefused(): void {
  const attempts = refused.splice(0);
  if (attempts.length > 0) throw new Error(`the test network guard refused a connection to: ${attempts.join(", ")}`);
}

afterEach(failOnRefused);
// For an attempt made outside a test: in a beforeAll or afterAll hook.
afterAll(failOnRefused);
