// Tests must never reach a real provider. Vitest loads this file as its global
// setup, which preloads it (NODE_OPTIONS --import) into every worker and every
// Node child that inherits the environment. The preload refuses DNS names other
// than localhost and connections to public addresses at once, and the run fails
// at teardown listing each refusal: a product that swallows a provider failure
// still cannot hide that a test configuration reached for the network.
import dns from "node:dns";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LOG = "SCIRETRIEVER_TEST_NETWORK_LOG";
// Loopback, private, link-local and documentation ranges stay open: local fakes
// and browser host rules use them; everything else is a real service.
const ranges =
  "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 ::/127 fc00::/7 fe80::/10 2001:db8::/32";
const local = new net.BlockList();
for (const [address, prefix] of ranges.split(" ").map((r) => r.split("/")))
  local.addSubnet(address, +prefix, net.isIPv4(address) ? "ipv4" : "ipv6");
const localName = (host) =>
  net.isIP(host) !== 0 || host === "localhost" || host.endsWith(".localhost");
const localAddress = (host) => {
  const bare = host.replace(/^\[|\]$/gu, "").replace(/^::ffff:(?=\d)/iu, "");
  const family = net.isIP(bare);
  return family === 0 || local.check(bare, family === 4 ? "ipv4" : "ipv6");
};
function refuse(target, code) {
  const where =
    globalThis.__vitest_worker__?.filepath ?? process.argv[1] ?? "node";
  const message = `test network guard refused ${target} (${where})`;
  if (process.env[LOG]) appendFileSync(process.env[LOG], `${message}\n`);
  process.emitWarning(message);
  return Object.assign(new Error(message), { code });
}

if (process.env[LOG]) {
  const lookup = dns.lookup;
  dns.lookup = function (hostname, ...rest) {
    if (localName(hostname)) return lookup.call(this, hostname, ...rest);
    const callback = rest.at(-1);
    const error = refuse(`DNS ${hostname}`, "ENOTFOUND");
    process.nextTick(() => callback(error));
    return {};
  };
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = async (hostname, ...rest) => {
    if (localName(hostname)) return lookupPromise(hostname, ...rest);
    throw refuse(`DNS ${hostname}`, "ENOTFOUND");
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options =
      typeof first === "object" && first !== null
        ? first
        : typeof first === "number" || /^\d+$/u.test(String(first))
          ? { port: first, host: typeof args[1] === "string" ? args[1] : "" }
          : { path: first };
    // A name is resolved through the guarded dns.lookup before it connects.
    if (options.path || localAddress(options.host || "localhost"))
      return connect.apply(this, args);
    const error = refuse(
      `connection to ${options.host}:${options.port}`,
      "ECONNREFUSED",
    );
    process.nextTick(() => this.destroy(error));
    return this;
  };
  syncBuiltinESMExports();
}

let directory;
export function setup() {
  directory = mkdtempSync(join(tmpdir(), "sciretriever-network-guard-"));
  process.env[LOG] = join(directory, "refused.log");
  const preload = `--import=${import.meta.url}`;
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload]
    .filter(Boolean)
    .join(" ");
}
export function teardown() {
  let refused = "";
  try {
    refused = readFileSync(process.env[LOG], "utf8");
  } catch {
    // No refusal was written.
  }
  rmSync(directory, { recursive: true, force: true });
  if (refused)
    throw new Error(
      `A test reached for a real network service; pin its configuration to local fakes:\n${refused}`,
    );
}
