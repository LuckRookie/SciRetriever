import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  parseMetadataObservation,
  parseWorkbenchView,
  type Literature,
  type WorkbenchObservation,
  type WorkbenchView,
} from "@sciretriever/contracts";
import { expect } from "vitest";
import type { Application } from "../src/bootstrap/application.js";
import { BrowserNetworkProxy } from "../src/network/browser-proxy.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";
import { resolveBrowserDestination } from "../src/network/policy.js";
import {
  browserModelToolCallId,
  latestBrowserObservationMessage,
} from "./browser-model-fixture.js";
import { workbenchLogin } from "./workbench-auth-fixture.js";

export const BROWSER_FIXTURE_MIB = 1024 * 1024;

export function createGate(): {
  readonly promise: Promise<void>;
  readonly release: () => void;
} {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Generate every byte of a valid one-page PDF with an uncompressed `mib` MiB stream. */
export async function* syntheticPdfChunks(mib: number): AsyncIterable<Buffer> {
  const streamBytes = mib * BROWSER_FIXTURE_MIB;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
  ];
  let head = "%PDF-1.7\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(head));
    head += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  offsets.push(Buffer.byteLength(head));
  head += `4 0 obj\n<< /Length ${streamBytes} >>\nstream\n`;
  const end = "\nendstream\nendobj\n";
  const xref = Buffer.byteLength(head) + streamBytes + Buffer.byteLength(end);
  yield Buffer.from(head);
  const chunk = Buffer.alloc(BROWSER_FIXTURE_MIB, 0x61);
  for (let offset = 0; offset < streamBytes; offset += chunk.length)
    yield chunk;
  yield Buffer.from(
    `${end}xref\n0 5\n0000000000 65535 f \n${offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n `)
      .join(
        "\n",
      )}\ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}

/** Stream-hash any async byte sequence without buffering the whole file in memory. */
export async function hashByteChunks(
  chunks: AsyncIterable<Uint8Array>,
): Promise<{ readonly byte_size: number; readonly sha256: string }> {
  const hash = createHash("sha256");
  let byte_size = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    byte_size += chunk.byteLength;
  }
  return { byte_size, sha256: hash.digest("hex") };
}

function vanishedFsError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

/** Read numeric direct child PIDs of `pid` from `/proc` without inspecting cmdline or env. */
export async function readChildPids(pid: number): Promise<number[]> {
  const children: number[] = [];
  try {
    for (const task of await readdir(`/proc/${pid}/task`)) {
      try {
        const raw = await readFile(
          `/proc/${pid}/task/${task}/children`,
          "utf8",
        );
        for (const child of raw.trim().split(/\s+/u))
          if (/^\d+$/u.test(child)) children.push(Number(child));
      } catch (error) {
        if (!vanishedFsError(error)) throw error;
      }
    }
  } catch (error) {
    if (!vanishedFsError(error)) throw error;
  }
  return children;
}

/** Read numeric process-tree RSS and descendant count, never cmdline or environ. */
async function readProcessTreeRss(): Promise<{
  rss: number;
  descendants: number;
}> {
  const pending = [process.pid];
  const seen = new Set<number>();
  let rss = 0;
  for (let index = 0; index < pending.length; index++) {
    const pid = pending[index]!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      rss += Number(/^VmRSS:\s+(\d+)\s+kB$/mu.exec(status)?.[1] ?? 0) * 1024;
      pending.push(...(await readChildPids(pid)));
    } catch (error) {
      if (!vanishedFsError(error)) throw error;
    }
  }
  return { rss, descendants: Math.max(0, seen.size - 1) };
}

/** Traverse only a fixture-owned directory without following symlinks. */
export async function measureDirectoryBytes(
  directory: string,
  include: (path: string) => boolean = () => true,
): Promise<{ readonly logical: number; readonly allocated: number }> {
  let logical = 0;
  let allocated = 0;
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const nested = await measureDirectoryBytes(path, include);
        logical += nested.logical;
        allocated += nested.allocated;
      } else if (entry.isFile() && include(path)) {
        try {
          const status = await lstat(path);
          if (status.isFile()) {
            logical += status.size;
            allocated += status.blocks * 512;
          }
        } catch (error) {
          if (!vanishedFsError(error)) throw error;
        }
      }
    }
  } catch (error) {
    if (!vanishedFsError(error)) throw error;
  }
  return { logical, allocated };
}

interface ResourceSampleEntry<TSnapshot> {
  readonly at_ms: number;
  readonly node_rss: number;
  readonly process_tree_rss: number;
  readonly descendants: number;
  readonly ledger: TSnapshot;
}

/**
 * Sample RSS and temporary disk usage strictly for this fixture's own
 * `filesRoot` staging/publication files and `nativeDirectories`.
 */
export async function startResourceSampler<TSnapshot = never>(options: {
  readonly filesRoot: string;
  readonly nativeDirectories: ReadonlySet<string>;
  readonly intervalMs?: number;
  readonly snapshotLedger?: () => TSnapshot;
}) {
  const initial = await readProcessTreeRss();
  const intervalMs = options.intervalMs ?? 100;
  const samples = options.snapshotLedger
    ? ([] as ResourceSampleEntry<TSnapshot>[])
    : undefined;
  const measurements = {
    sample_interval_ms: intervalMs,
    sample_count: 0,
    node_rss_initial: process.memoryUsage().rss,
    node_rss_sampled_peak: process.memoryUsage().rss,
    process_tree_rss_initial: initial.rss,
    process_tree_rss_sampled_peak: initial.rss,
    peak_descendant_count: initial.descendants,
    temporary_logical_sampled_peak: 0,
    temporary_allocated_sampled_peak: 0,
    ...(samples ? { samples } : {}),
  };
  let running: Promise<void> | undefined;
  let failure: unknown;
  const sample = async () => {
    const tree = await readProcessTreeRss();
    const nodeRss = process.memoryUsage().rss;
    measurements.node_rss_sampled_peak = Math.max(
      measurements.node_rss_sampled_peak,
      nodeRss,
    );
    measurements.process_tree_rss_sampled_peak = Math.max(
      measurements.process_tree_rss_sampled_peak,
      tree.rss,
    );
    measurements.peak_descendant_count = Math.max(
      measurements.peak_descendant_count,
      tree.descendants,
    );
    const native = await Promise.all(
      [...options.nativeDirectories].map((directory) =>
        measureDirectoryBytes(directory),
      ),
    );
    const storage = await measureDirectoryBytes(
      options.filesRoot,
      (path) =>
        path.includes("/.staging/") ||
        /\/.sciretriever-publication-[^/]+$/u.test(path),
    );
    measurements.temporary_logical_sampled_peak = Math.max(
      measurements.temporary_logical_sampled_peak,
      native.reduce((sum, item) => sum + item.logical, storage.logical),
    );
    measurements.temporary_allocated_sampled_peak = Math.max(
      measurements.temporary_allocated_sampled_peak,
      native.reduce((sum, item) => sum + item.allocated, storage.allocated),
    );
    if (samples && options.snapshotLedger) {
      samples.push({
        at_ms: performance.now(),
        node_rss: nodeRss,
        process_tree_rss: tree.rss,
        descendants: tree.descendants,
        ledger: options.snapshotLedger(),
      });
    }
    measurements.sample_count++;
  };
  await sample();
  const timer = setInterval(() => {
    if (running) return;
    running = sample()
      .catch((error: unknown) => {
        failure = error;
      })
      .finally(() => {
        running = undefined;
      });
  }, intervalMs);
  return {
    measurements,
    stop: async () => {
      clearInterval(timer);
      await running;
      if (failure !== undefined) throw failure;
      await sample();
    },
  };
}

export async function listenLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

export async function closeLoopback(
  ...servers: readonly Server[]
): Promise<void> {
  for (const server of servers) server.closeAllConnections();
  await Promise.all(
    servers.map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
}

/**
 * Create an isolated loopback BrowserNetworkProxy, NetworkBudgetCoordinator and
 * navigation admission boundary for one offline production browser test case.
 */
export function createLoopbackBrowserNetwork(options: {
  readonly port: number;
  readonly maxConcurrency?: number;
  readonly maxHostConcurrency?: number;
  readonly maxResponseBytes?: number;
}) {
  const resolver = () => ["127.0.0.1"];
  const policy = {
    allowed_schemes: ["http"] as const,
    allowed_classes: ["loopback"] as const,
    allowed_addresses: ["127.0.0.1"],
    allowed_ports: [{ scheme: "http" as const, port: options.port }],
  };
  const budget = new NetworkBudgetCoordinator();
  const proxy = new BrowserNetworkProxy({
    resolver,
    policy,
    coordinator: budget,
    limits: {
      maxConcurrency: options.maxConcurrency ?? 8,
      maxHostConcurrency: options.maxHostConcurrency ?? 8,
      maxResponseBytes: options.maxResponseBytes ?? Number.MAX_SAFE_INTEGER,
      maxRedirects: 0,
      maxRetries: 0,
    },
  });
  return {
    budget,
    proxy,
    async startApplicationNetworkOptions() {
      return {
        browserProxy: await proxy.start(),
        browserAdmitNavigation: async (url: string) =>
          (await resolveBrowserDestination(url, resolver, policy)).url.url,
        acquisitionAssembly: {
          doiLandingSource: {
            source_name: "doi-landing",
            ready: true,
            discover: async () => [],
          },
        },
      };
    },
    async close() {
      await proxy.close();
      budget.close();
    },
  };
}

/** Write an offline loopback browser `config.toml` into `home/.sciretriever`. */
export async function writeOfflineBrowserConfig(
  home: string,
  options: {
    readonly modelBaseUrl: string;
    readonly profile: string;
    readonly modelName?: string;
    readonly includePaths?: boolean;
    readonly maxConcurrency?: number;
  },
): Promise<void> {
  const modelName = options.modelName ?? "browser";
  const prefix = options.includePaths
    ? `[paths]\ncatalog_path=${JSON.stringify(join(home, "catalog.sqlite"))}\nartifact_root=${JSON.stringify(join(home, "artifacts"))}\n`
    : "";
  const execution =
    options.maxConcurrency === undefined
      ? ""
      : `[execution]\nmax_concurrency = ${options.maxConcurrency}\n`;
  await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, ".sciretriever", "config.toml"),
    prefix +
      `[providers.fixture]\napi = "openai-chat-completions"\nbase_url = ${JSON.stringify(options.modelBaseUrl)}\n` +
      `[models."fixture/${modelName}"]\nimage = true\nstream = false\n` +
      `[browser]\nenabled = true\nmodel = "fixture/${modelName}"\nprofile = ${JSON.stringify(options.profile)}\n` +
      execution +
      `[sources.acquisition]\nmode = "custom"\nproviders = []\n`,
    { mode: 0o600 },
  );
}

/** Seed one literature record plus its synthetic landing-page metadata observation. */
export async function seedLandingPageLiterature(
  app: Application,
  input: {
    readonly literature: Literature;
    readonly observationId: string;
    readonly provenanceId: string;
    readonly sourceRecordId: string;
    readonly landingUrl: string;
    readonly observedAt?: string;
  },
): Promise<void> {
  await app.database.putLiterature(input.literature);
  await app.observations.publish({
    ...parseMetadataObservation({
      source_type: null,
      source_type_mapping_version: null,
      observation_id: input.observationId,
      provenance: {
        provenance_id: input.provenanceId,
        source_kind: "metadata-provider",
        source_name: "fixture",
        source_record_id: input.sourceRecordId,
        observed_at: input.observedAt ?? "2026-10-05T00:00:00Z",
        input_sha256: "a".repeat(64),
        parameters_sha256: null,
      },
      metadata: input.literature.metadata,
      version_role: "published",
      version_links: [],
      asset_hints: [
        {
          url: input.landingUrl,
          kind: "landing-page",
          media_type: null,
          asset_role: null,
          version_role: "published",
          access_status: "open",
          license: null,
        },
      ],
      reference_texts: [],
      declared_keywords: [],
      reference_count: 0,
      cited_by_count: 0,
    }),
    literature_id: input.literature.literature_id,
  });
}

/** Decode an OpenAI-format browser model request body into its latest observation. */
export function decodeBrowserModelObservation(
  body: Uint8Array,
): WorkbenchObservation {
  const wire = JSON.parse(new TextDecoder().decode(body)) as {
    readonly messages: readonly {
      readonly content: readonly {
        readonly type: string;
        readonly text?: string;
      }[];
    }[];
  };
  const text = latestBrowserObservationMessage(wire).content.find(
    (part) => part.type === "text",
  )?.text;
  if (!text) throw new Error("observation unavailable");
  return JSON.parse(text) as WorkbenchObservation;
}

/** Read an incoming loopback OpenAI-format browser model request and decode its latest observation. */
export async function readBrowserModelRequest<
  TWire extends { readonly messages: readonly unknown[] } = {
    readonly messages: readonly {
      readonly content: readonly {
        readonly type: string;
        readonly text?: string;
      }[];
    }[];
  },
>(
  request: IncomingMessage,
): Promise<{
  readonly wire: TWire;
  readonly observation: WorkbenchObservation;
}> {
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.from(chunk as Uint8Array));
  const wire = JSON.parse(Buffer.concat(chunks).toString()) as TWire;
  const observation = JSON.parse(
    latestBrowserObservationMessage(wire).content.find(
      (part) => part.type === "text",
    )!.text!,
  ) as WorkbenchObservation;
  return { wire, observation };
}

/** Build one OpenAI tool-call completion JSON payload for a browser action. */
export function browserActionCompletionBody(
  action: Record<string, unknown>,
  options: {
    readonly model?: string;
    readonly includeAssistantRole?: boolean;
    readonly promptTokens?: number;
    readonly completionTokens?: number;
  } = {},
): string {
  return JSON.stringify({
    model: options.model ?? "browser",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          ...(options.includeAssistantRole
            ? { role: "assistant", content: null }
            : {}),
          tool_calls: [
            {
              id: browserModelToolCallId(),
              type: "function",
              function: {
                name: "browser_action",
                arguments: JSON.stringify({ action }),
              },
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: options.promptTokens ?? 1,
      completion_tokens: options.completionTokens ?? 1,
    },
  });
}

/** Log into a standalone production workbench and attach one independent tab client grant. */
export async function attachProductionWorkbenchClient(
  origin: string,
  options: {
    readonly formatPostError?: (context: {
      readonly path: string;
      readonly status: number;
      readonly requested: unknown;
      readonly result: { readonly view?: unknown; readonly code?: string };
      readonly clientId: string;
    }) => string;
  } = {},
) {
  const authCookie = await workbenchLogin(origin);
  const root = await fetch(origin, { headers: { Cookie: authCookie } });
  const cookie = `${authCookie}; ${root.headers.get("set-cookie")!.split(";")[0]!}`;
  const clientResponse = await fetch(`${origin}/api/clients`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: origin,
      "Content-Type": "application/json",
      "X-Workbench-Init": "1",
    },
    body: "{}",
  });
  const client = (await clientResponse.json()) as {
    client_id: string;
    csrf: string;
  };
  const view = async (): Promise<WorkbenchView> =>
    parseWorkbenchView(
      await (
        await fetch(`${origin}/api/view?client_id=${client.client_id}`, {
          headers: { Cookie: cookie },
        })
      ).json(),
    );
  const post = async (path: string, value: unknown): Promise<WorkbenchView> => {
    const response = await fetch(
      `${origin}${path}?client_id=${client.client_id}`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Content-Type": "application/json",
          "X-Workbench-CSRF": client.csrf,
        },
        body: JSON.stringify(value),
      },
    );
    const result = (await response.json()) as {
      view?: unknown;
      code?: string;
    };
    const message = options.formatPostError?.({
      path,
      status: response.status,
      requested: value,
      result,
      clientId: client.client_id,
    });
    expect(response.status, message).toBe(200);
    return parseWorkbenchView(result.view);
  };
  return { client, cookie, view, post };
}
