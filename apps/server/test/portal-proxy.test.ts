import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PortalProxy } from "../src/workbench/portal-proxy.js";

/**
 * A library in its own process: it answers as soon as the body is in, and
 * says how many of the portal's connections are still open.
 */
const LIBRARY = `
const server = require("node:http").createServer((req, res) => {
  req.resume();
  req.on("end", () => { res.writeHead(201); res.end("{}"); });
}).listen(process.argv[1], () => process.send("ready"));
process.on("message", () => server.getConnections((_, n) => process.send(n)));
`;

// On a busy machine the library answered and closed before the portal's last
// (empty) write, which failed with EPIPE: the page saw “文献库暂时不可用”.
// Pinned to one core (`taskset -c 0`) about half failed so before the fix.
it("hands back every answer to a small POST, and closes each connection to the library itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-proxy-"));
  const socketPath = join(dir, "l.sock");
  const library = fork("-e", [LIBRARY, socketPath], { execArgv: [] });
  const proxy = new PortalProxy("sr_session");
  const portal = createServer((req, res) => {
    void proxy.forwardHttp(req, res, socketPath, null);
  });
  const said = () => new Promise((done) => library.once("message", done));
  try {
    await said();
    await new Promise<void>((done) => portal.listen(0, "127.0.0.1", done));
    const { port } = portal.address() as { port: number };
    const statuses: number[] = [];
    for (let i = 0; i < 200; i++)
      statuses.push(
        await new Promise<number>((done, fail) => {
          const req = request({ port, method: "POST", path: "/api/clients" });
          req.on("response", (res) => {
            res.resume();
            res.on("end", () => done(res.statusCode ?? 0));
          });
          req.on("error", fail);
          req.end("{}");
        }),
      );
    expect(statuses.filter((status) => status !== 201)).toEqual([]);
    await expect
      .poll(async () => {
        library.send("count");
        return said();
      })
      .toBe(0);
  } finally {
    await new Promise((done) => portal.close(done));
    library.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
