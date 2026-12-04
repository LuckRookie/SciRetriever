import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildBrowserExtension } from "../../../scripts/build-browser-extension.mjs";
import { LibraryClient } from "../src/capture.js";
import { uploadPending, type FileSource } from "../src/upload.js";

/**
 * Plan 28 block 16.5: the background uploads a confirmed batch's files one at
 * a time, from the library's list of files it still waits for, and goes on
 * after the browser stopped it. Here the built background runs in a worker
 * thread against a fake library and a fake Zotero local API (no real server,
 * no real library); stopping the background is `worker.terminate()`.
 */
const BATCH = "00000000-0000-4000-8000-0000000000b1";
const TOKEN = "srt1_background";
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "sciretriever-upload-"));
  await buildBrowserExtension(join(directory, "extension"));
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

interface Synthetic {
  file_id: string;
  external_id: string;
  file_name: string;
  size_bytes: number;
  action: "upload" | "hash";
  bytes: Buffer;
  sha256: string;
}
/** `count` synthetic PDFs of 4–40 KB; every fifth one the library only checks by hash. */
function synthetic(count: number): Synthetic[] {
  let seed = 16_5;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31);
  return Array.from({ length: count }, (_, i) => {
    const size = 4096 + (next() % 36_864);
    const bytes = Buffer.alloc(size);
    bytes.write(`%PDF-1.4\n% synthetic ${i}\n`);
    for (let at = 40; at + 4 <= size; at += 4) bytes.writeUInt32LE(next(), at);
    const key = `K${String(i).padStart(7, "0")}`;
    return {
      file_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      external_id: key,
      file_name: `${key}.pdf`,
      size_bytes: size,
      action: i % 5 === 4 ? "hash" : "upload",
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

const body = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};
const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
};

/**
 * A fake library: one confirmed batch whose files are pending until handed
 * over. It counts every delivery it accepts, so a file sent twice shows.
 * `hold(n, file)` runs before the n-th bytes request is read; `after(n)`
 * after the n-th delivery is recorded and before its reply.
 */
async function fakeLibrary(
  files: Synthetic[],
  hooks: {
    hold?: (request: number) => Promise<"drop" | void>;
    after?: (delivered: number) => Promise<void>;
  } = {},
) {
  const settled = new Map<string, "uploaded" | "existing">();
  const deliveries = new Map<string, number>();
  const state = {
    revoked: false,
    requests: 0,
    delivered: 0,
    bytesSeen: 0,
    // File requests open at once, and the most there ever were.
    open: 0,
    most: 0,
  };
  const byId = new Map(files.map((f) => [f.file_id, f]));
  const status = (f: Synthetic) => ({
    file_id: f.file_id,
    external_id: f.external_id,
    record_external_id: `item-${f.external_id}`,
    literature_id: "00000000-0000-4000-8000-0000000000a1",
    file_name: f.file_name,
    size_bytes: f.size_bytes,
    expected_sha256: null,
    action: f.action,
    status: settled.get(f.file_id) ?? "pending",
    sha256: settled.has(f.file_id) ? f.sha256 : null,
    reason: null,
  });
  const server = createServer(async (request, response) => {
    state.requests++;
    const reply = (code: number, value: unknown) => {
      if (response.destroyed) return;
      response.writeHead(code, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const ok = (result: unknown) => reply(200, { protocol_version: 1, result });
    if (request.headers.authorization !== `Bearer ${TOKEN}` || state.revoked)
      return reply(401, { code: "device-revoked" });
    const path = new URL(request.url ?? "/", "http://x").pathname;
    const base = `/api/v1/intake/batches/${BATCH}`;
    if (path === `${base}/status`) {
      await body(request);
      return ok({
        batch: { batch_id: BATCH, state: "running", progress: null },
      });
    }
    if (path === `${base}/files`) {
      const { request: asked } = JSON.parse((await body(request)).toString());
      const pending = files.filter(
        (f) =>
          !settled.has(f.file_id) &&
          (asked.cursor === null || f.file_id > asked.cursor),
      );
      const page = pending.slice(0, asked.limit);
      return ok({
        items: page.map(status),
        next_cursor: pending.length > page.length ? page.at(-1)!.file_id : null,
      });
    }
    const match = /\/files\/([^/]+)\/(bytes|hash)$/u.exec(path);
    const file = match ? byId.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !file) return reply(404, { code: "not-found" });
    state.open++;
    state.most = Math.max(state.most, state.open);
    response.on("close", () => state.open--);
    let sha: string;
    if (match[2] === "bytes") {
      const n = state.bytesSeen + 1;
      state.bytesSeen = n;
      if ((await hooks.hold?.(n)) === "drop") {
        request.destroy();
        return;
      }
      const bytes = await body(request);
      if (file.action !== "upload")
        return reply(409, { code: "intake-file-action-mismatch" });
      sha = createHash("sha256").update(bytes).digest("hex");
    } else {
      const { request: asked } = JSON.parse((await body(request)).toString());
      if (file.action !== "hash")
        return reply(409, { code: "intake-file-action-mismatch" });
      sha = asked.sha256;
    }
    if (sha !== file.sha256) return reply(409, { code: "intake-file-sha256" });
    deliveries.set(file.file_id, (deliveries.get(file.file_id) ?? 0) + 1);
    settled.set(file.file_id, file.action === "hash" ? "existing" : "uploaded");
    state.delivered++;
    await hooks.after?.(state.delivered);
    return ok({ file: status(file) });
  });
  return { url: await listen(server), server, state, deliveries, settled };
}

/** A fake Zotero local API that gives each attachment's bytes. */
async function fakeZotero(files: Synthetic[]) {
  const byKey = new Map(files.map((f) => [f.external_id, f]));
  const server = createServer((request, response) => {
    const match = /^\/api\/users\/0\/items\/([A-Z0-9]{8})\/file$/u.exec(
      request.url ?? "",
    );
    const file = match ? byKey.get(match[1]!) : undefined;
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/pdf" });
    response.end(file.bytes);
  });
  return { url: await listen(server), server };
}

/** The background, started as the browser starts it; `heap` is its largest heap so far. */
function background(storage: string) {
  const worker = new Worker(
    new URL("./background-worker.mjs", import.meta.url),
    {
      workerData: {
        bundle: pathToFileURL(join(directory, "extension", "background.js"))
          .href,
        storage,
      },
    },
  );
  const seen = { heap: 0, alarms: 0 };
  worker.on("message", (message: { heap?: number; alarm?: string }) => {
    if (message.heap) seen.heap = Math.max(seen.heap, message.heap);
    if (message.alarm) seen.alarms++;
  });
  worker.on("error", () => undefined);
  return { worker, seen };
}
const stored = async (storage: string) =>
  JSON.parse(await readFile(storage, "utf8")) as {
    token?: string;
    upload?: Record<string, unknown>;
  };
async function until(check: () => Promise<boolean>, timeout = 300_000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 50));
  }
}

it("uploads 2,000 files one at a time, goes on after the background is stopped twice, and hands each over once", async () => {
  const files = synthetic(2000);
  // Stopped once just after a delivery was accepted and before its reply,
  // once while a file's bytes were on their way and not yet accepted.
  let current: ReturnType<typeof background> | null = null;
  const stops: Promise<number>[] = [];
  const library = await fakeLibrary(files, {
    after: async (delivered) => {
      if (delivered === 700) stops.push(current!.worker.terminate());
    },
    hold: async () => {
      if (library.state.delivered >= 1400 && stops.length === 1) {
        stops.push(current!.worker.terminate());
        return "drop";
      }
    },
  });
  const zotero = await fakeZotero(files);
  const storage = join(directory, "storage-2000.json");
  await writeFile(
    storage,
    JSON.stringify({
      address: library.url,
      token: TOKEN,
      upload: { batch_id: BATCH, library: "user", zotero: zotero.url },
    }),
  );
  const started = performance.now();
  const rss = process.memoryUsage().rss;
  let heap = 0;
  try {
    for (let run = 0; run < 3; run++) {
      current = background(storage);
      const stopped = stops.length;
      await until(
        async () =>
          stops.length > stopped ||
          (await stored(storage)).upload?.done === true,
      );
      if (stops.length > stopped) await stops.at(-1);
      else await current.worker.terminate();
      heap = Math.max(heap, current.seen.heap);
      if ((await stored(storage)).upload?.done) break;
    }
    const seconds = (performance.now() - started) / 1000;
    // Every file handed over, none twice; the hashed ones only by their hash.
    expect(stops.length).toBe(2);
    // One file at a time.
    expect(library.state.most).toBe(1);
    expect(library.settled.size).toBe(2000);
    expect([...library.deliveries.values()].every((n) => n === 1)).toBe(true);
    expect(library.deliveries.size).toBe(2000);
    expect(
      [...library.settled.values()].filter((s) => s === "existing").length,
    ).toBe(400);
    expect((await stored(storage)).upload).toEqual({
      batch_id: BATCH,
      library: "user",
      zotero: zotero.url,
      paused: null,
      done: true,
    });
    const megabytes = files.reduce((n, f) => n + f.size_bytes, 0) / 2 ** 20;
    console.log(
      `16.5 upload: 2000 files (1600 bytes, 400 hash, ${megabytes.toFixed(1)} MiB), 2 stops, ${seconds.toFixed(1)} s; background heap peak ${(heap / 2 ** 20).toFixed(1)} MiB; test process RSS ${(rss / 2 ** 20).toFixed(0)} → ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB; ${library.state.requests} library requests`,
    );
  } finally {
    library.server.close();
    zotero.server.close();
  }
}, 600_000);

it("stops when the token is revoked, asks to connect again, and goes on once connected", async () => {
  const files = synthetic(300);
  const library = await fakeLibrary(files, {
    after: async (delivered) => {
      if (delivered === 100) library.state.revoked = true;
    },
  });
  const zotero = await fakeZotero(files);
  const storage = join(directory, "storage-revoked.json");
  await writeFile(
    storage,
    JSON.stringify({
      address: library.url,
      token: TOKEN,
      upload: { batch_id: BATCH, library: "user", zotero: zotero.url },
    }),
  );
  try {
    const first = background(storage);
    await until(
      async () => (await stored(storage)).upload?.paused === "device-revoked",
      60_000,
    );
    // The token is gone, as the popup drops it: the popup asks to connect again.
    expect("token" in (await stored(storage))).toBe(false);
    const asked = library.state.requests;
    await new Promise((done) => setTimeout(done, 1500));
    expect(library.state.requests).toBe(asked);
    expect(library.deliveries.size).toBe(100);
    await first.worker.terminate();
    // Connected again: the background goes on from the library's list.
    library.state.revoked = false;
    await writeFile(
      storage,
      JSON.stringify({ ...(await stored(storage)), token: TOKEN }),
    );
    const second = background(storage);
    await until(
      async () => (await stored(storage)).upload?.done === true,
      120_000,
    );
    await second.worker.terminate();
    expect(library.deliveries.size).toBe(300);
    expect([...library.deliveries.values()].every((n) => n === 1)).toBe(true);
  } finally {
    library.server.close();
    zotero.server.close();
  }
}, 300_000);

it("reports only the sha256 of a file the library checks by hash, and goes on past a file it cannot find", async () => {
  const files = synthetic(10);
  const library = await fakeLibrary(files);
  const sent: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    sent.push(`${new URL(String(input)).pathname}`);
    expect(init?.credentials).toBe("omit");
    return fetch(input, init);
  };
  // The fourth file is not to be found.
  const source: FileSource = {
    read: async (file) =>
      file.external_id === files[3]!.external_id
        ? { reason: "zotero-file-404" }
        : new Blob([files.find((f) => f.file_id === file.file_id)!.bytes]),
  };
  try {
    const outcome = await uploadPending({
      client: new LibraryClient(library.url, TOKEN, recording),
      batch: BATCH,
      source,
    });
    expect(outcome.kind).toBe("done");
    if (outcome.kind !== "done") return;
    expect(outcome.delivered).toBe(9);
    expect([...outcome.failed]).toEqual([
      [files[3]!.file_id, "zotero-file-404"],
    ]);
    // Files 4 and 9 (every fifth) go by hash only; no bytes for them.
    const route = (f: Synthetic, kind: string) =>
      `/api/v1/intake/batches/${BATCH}/files/${f.file_id}/${kind}`;
    expect(sent).toContain(route(files[4]!, "hash"));
    expect(sent).not.toContain(route(files[4]!, "bytes"));
    expect(sent).toContain(route(files[0]!, "bytes"));
    expect(sent).not.toContain(route(files[3]!, "bytes"));
    expect(library.settled.get(files[4]!.file_id)).toBe("existing");
  } finally {
    library.server.close();
  }
}, 60_000);
