import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { crc32 as nativeCrc32, inflateRaw } from "node:zlib";
import {
  ContractValidationError,
  sha256,
  canonicalJsonBytes,
  parseRawParse,
  parseRawParseInput,
  rawParseIdentity,
  type RawParseProfile,
} from "@sciretriever/contracts";
import {
  MINERU_RELEASE,
  MINERU_PROTOCOL,
  MINERU_RAW_ARCHIVE_VERSION,
  mineruRequestFields,
} from "./profile.js";
import {
  ParsingFailure,
  type StagedParserArtifact,
  type StagedRawParseOutput,
} from "../../ports.js";
import { TypeScriptParserArtifactRules } from "../../artifact-rules.js";

const inflateRawAsync = promisify(inflateRaw);
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_JSON_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_ARCHIVE_WORKERS = 2;
const MAX_ARCHIVE_WAITERS = 16;
const ARCHIVE_WORKER_TIMEOUT_MS = 30_000;
const STORED_ENTRY_SLICE_MS = 20;

function fail(): never {
  throw new ParsingFailure("parser-structure");
}
function u16(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > bytes.byteLength) fail();
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}
function u32(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.byteLength) fail();
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}
function text(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail();
  }
}
function safePath(value: string): string {
  let candidate = value;
  for (let round = 0; round < 8 && candidate.includes("%"); round += 1) {
    if (/%(?![0-9a-f]{2})/iu.test(candidate)) fail();
    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) break;
      candidate = decoded;
    } catch {
      fail();
    }
  }
  if (
    !candidate ||
    candidate.includes("%") ||
    candidate.length > 2048 ||
    candidate.includes("\\") ||
    [...candidate].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 31 || code === 127;
    }) ||
    candidate.startsWith("/") ||
    candidate.startsWith("~/") ||
    /^[A-Za-z]:/u.test(candidate)
  )
    fail();
  const parts = candidate.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) fail();
  return parts.join("/").normalize("NFC");
}
interface Entry {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly compressed: number;
  readonly size: number;
  readonly crc: number;
  readonly localOffset: number;
  readonly externalAttributes: number;
  readonly madeBy: number;
}
function parseZip(bytes: Uint8Array): readonly Entry[] {
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_ARCHIVE_BYTES) fail();
  let eocd = -1;
  for (
    let index = bytes.byteLength - 22;
    index >= Math.max(0, bytes.byteLength - 65_557);
    index -= 1
  )
    if (u32(bytes, index) === 0x06054b50) {
      eocd = index;
      break;
    }
  if (eocd < 0) fail();
  const disk = u16(bytes, eocd + 4);
  const centralDisk = u16(bytes, eocd + 6);
  const count = u16(bytes, eocd + 10);
  const centralSize = u32(bytes, eocd + 12);
  const centralOffset = u32(bytes, eocd + 16);
  const commentSize = u16(bytes, eocd + 20);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    count > MAX_ENTRIES ||
    centralOffset + centralSize > eocd ||
    eocd + 22 + commentSize > bytes.byteLength
  )
    fail();
  const entries: Entry[] = [];
  const names = new Set<string>();
  let offset = centralOffset;
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (u32(bytes, offset) !== 0x02014b50) fail();
    const flags = u16(bytes, offset + 8);
    const method = u16(bytes, offset + 10);
    const crc = u32(bytes, offset + 16);
    const compressed = u32(bytes, offset + 20);
    const size = u32(bytes, offset + 24);
    const nameLength = u16(bytes, offset + 28);
    const extraLength = u16(bytes, offset + 30);
    const commentLength = u16(bytes, offset + 32);
    const localOffset = u32(bytes, offset + 42);
    const externalAttributes = u32(bytes, offset + 38);
    const madeBy = u16(bytes, offset + 4);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > eocd || flags & 1 || (method !== 0 && method !== 8)) fail();
    const name = safePath(
      text(bytes.subarray(offset + 46, offset + 46 + nameLength)),
    );
    const folded = name.toLocaleLowerCase();
    const unixMode = externalAttributes >>> 16;
    const fileType = unixMode & 0xf000;
    if (
      names.has(folded) ||
      name.endsWith("/") ||
      externalAttributes & 0x10 ||
      (madeBy >>> 8 === 3 && fileType !== 0 && fileType !== 0x8000)
    )
      fail();
    if (
      size > MAX_ENTRY_BYTES ||
      compressed > MAX_ARCHIVE_BYTES ||
      size > Math.max(compressed, 1) * 200
    )
      fail();
    total += size;
    if (total > MAX_TOTAL_BYTES) fail();
    entries.push({
      name,
      method,
      flags,
      compressed,
      size,
      crc,
      localOffset,
      externalAttributes,
      madeBy,
    });
    names.add(folded);
    offset = end;
  }
  return Object.freeze(entries);
}
async function entryBytes(
  archive: Uint8Array,
  entry: Entry,
): Promise<Uint8Array> {
  const offset = entry.localOffset;
  if (u32(archive, offset) !== 0x04034b50) fail();
  const nameLength = u16(archive, offset + 26);
  const extraLength = u16(archive, offset + 28);
  const localName = safePath(
    text(archive.subarray(offset + 30, offset + 30 + nameLength)),
  );
  if (
    localName !== entry.name ||
    u16(archive, offset + 6) !== entry.flags ||
    u16(archive, offset + 8) !== entry.method ||
    (!(entry.flags & 0x8) &&
      (u32(archive, offset + 14) !== entry.crc ||
        u32(archive, offset + 18) !== entry.compressed ||
        u32(archive, offset + 22) !== entry.size))
  )
    fail();
  const start = offset + 30 + nameLength + extraLength;
  const end = start + entry.compressed;
  if (end > archive.byteLength) fail();
  const compressed = archive.subarray(start, end);
  let bytes: Uint8Array;
  try {
    bytes =
      entry.method === 0
        ? compressed
        : await inflateRawAsync(compressed, {
            maxOutputLength: MAX_ENTRY_BYTES,
          });
  } catch {
    fail();
  }
  if (bytes.byteLength !== entry.size || nativeCrc32(bytes) >>> 0 !== entry.crc)
    fail();
  return bytes;
}
function mediaType(name: string): string {
  const suffix = name.toLowerCase().split(".").at(-1) ?? "";
  return (
    (
      {
        avif: "image/avif",
        bmp: "image/bmp",
        csv: "text/csv",
        gif: "image/gif",
        jpeg: "image/jpeg",
        jpg: "image/jpeg",
        json: "application/json",
        pdf: "application/pdf",
        png: "image/png",
        svg: "image/svg+xml",
        tex: "text/plain",
        txt: "text/plain",
        webp: "image/webp",
      } as Record<string, string>
    )[suffix] ?? "application/octet-stream"
  );
}
function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

let activeArchiveWorkers = 0;
const archiveWorkerWaiters: {
  readonly resolve: (release: () => void) => void;
  readonly reject: (reason: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly abort: () => void;
}[] = [];

function releaseArchiveWorker(): void {
  const next = archiveWorkerWaiters.shift();
  if (next) {
    next.signal?.removeEventListener("abort", next.abort);
    next.resolve(releaseArchiveWorker);
  } else activeArchiveWorkers--;
}

function acquireArchiveWorker(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted)
    return Promise.reject(new ParsingFailure("parser-cancelled"));
  if (activeArchiveWorkers < MAX_ARCHIVE_WORKERS) {
    activeArchiveWorkers++;
    return Promise.resolve(releaseArchiveWorker);
  }
  if (archiveWorkerWaiters.length >= MAX_ARCHIVE_WAITERS)
    return Promise.reject(new ParsingFailure("parser-unavailable"));
  return new Promise((resolve, reject) => {
    const abort = () => {
      const index = archiveWorkerWaiters.findIndex(
        (waiter) => waiter.abort === abort,
      );
      if (index >= 0) archiveWorkerWaiters.splice(index, 1);
      signal?.removeEventListener("abort", abort);
      reject(new ParsingFailure("parser-cancelled"));
    };
    archiveWorkerWaiters.push({ resolve, reject, signal, abort });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

interface ArchiveWorkerSuccess {
  readonly ok: true;
  readonly pageCount: number;
  readonly pageSizes: readonly (readonly [number, number])[];
  readonly blockReferences: readonly string[];
  readonly references: readonly string[];
  readonly blocksBytes: Uint8Array;
}

interface ArchiveWorkerFailure {
  readonly ok: false;
  readonly code: "parser-structure";
  readonly source_type?: string;
}

/**
 * Offload strict JSON parsing, content-list conversion and canonical JSON
 * encoding to a bounded one-shot worker thread (same pool pattern as
 * extraction/spec.ts) so large MinerU payloads never stall the main loop.
 */
async function runArchiveWorker(
  payload: {
    readonly middleBytes: Uint8Array;
    readonly privateBytes: Uint8Array;
    readonly markdownBytes: Uint8Array;
    readonly profile: RawParseProfile;
    readonly expectedPageCount?: number;
  },
  signal?: AbortSignal,
): Promise<ArchiveWorkerSuccess> {
  const release = await acquireArchiveWorker(signal);
  if (signal?.aborted) {
    release();
    throw new ParsingFailure("parser-cancelled");
  }
  const source = import.meta.url.endsWith(".ts");
  let worker: Worker | undefined;
  try {
    worker = new Worker(
      new URL(
        source ? "./archive-worker.ts" : "./archive-worker.js",
        import.meta.url,
      ),
      {
        workerData: payload,
        resourceLimits: {
          maxOldGenerationSizeMb: 512,
          maxYoungGenerationSizeMb: 64,
          codeRangeSizeMb: 32,
          stackSizeMb: 4,
        },
        execArgv: [
          ...process.execArgv.filter(
            (arg) =>
              arg !== "--experimental-strip-types" &&
              !arg.startsWith("--input-type"),
          ),
          ...(source ? ["--experimental-strip-types"] : []),
        ],
      },
    );
    return await new Promise<ArchiveWorkerSuccess>((resolve, reject) => {
      let settled = false;
      const done = (
        result: ArchiveWorkerSuccess | ArchiveWorkerFailure | null,
        error?: ParsingFailure,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        worker?.removeAllListeners("message");
        worker?.removeAllListeners("error");
        worker?.removeAllListeners("exit");
        if (error) reject(error);
        else if (
          result?.ok === true &&
          result.blocksBytes instanceof Uint8Array
        )
          resolve(result);
        else if (result?.ok === false)
          reject(new ParsingFailure("parser-structure", result.source_type));
        else reject(new ParsingFailure("parser-structure"));
      };
      const timer = setTimeout(
        () => done(null, new ParsingFailure("parser-structure")),
        ARCHIVE_WORKER_TIMEOUT_MS,
      );
      const abort = () => done(null, new ParsingFailure("parser-cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      worker!.once(
        "message",
        (result: ArchiveWorkerSuccess | ArchiveWorkerFailure) => done(result),
      );
      worker!.once("error", () =>
        done(null, new ParsingFailure("parser-structure")),
      );
      worker!.once("exit", () =>
        done(null, new ParsingFailure("parser-structure")),
      );
      if (signal?.aborted) abort();
    });
  } finally {
    try {
      await worker?.terminate();
    } finally {
      release();
    }
  }
}

async function artifact(
  bytes: Uint8Array,
  type: string,
): Promise<StagedParserArtifact> {
  return {
    bytes,
    artifact: {
      sha256: await sha256(bytes),
      media_type: type,
      byte_size: bytes.byteLength,
    },
  };
}

export interface MinerUArchiveOptions {
  readonly source_asset_id: string;
  readonly source_sha256: string;
  readonly page_count?: number;
  readonly model_identity: string;
  readonly parameters_sha256?: string;
  readonly signal?: AbortSignal;
}

/** Convert the bounded dual-profile MinerU output; no legacy output fallback. */
export async function convertMinerURawArchive(
  archive: Uint8Array,
  options: MinerUArchiveOptions & { readonly profile: RawParseProfile },
): Promise<StagedRawParseOutput> {
  try {
    if (options.signal?.aborted) throw new ParsingFailure("parser-cancelled");
    if (
      !(archive instanceof Uint8Array) ||
      archive.byteLength > MAX_ARCHIVE_BYTES
    )
      fail();
    const fields = mineruRequestFields(options.profile);
    const entries = parseZip(archive);
    const files = new Map<string, Uint8Array>();
    let sliceStart = performance.now();
    for (const entry of entries) {
      if (options.signal?.aborted) throw new ParsingFailure("parser-cancelled");
      const bytes = await entryBytes(archive, entry);
      files.set(entry.name, bytes);
      if (
        entry.method === 0 &&
        performance.now() - sliceStart >= STORED_ENTRY_SLICE_MS
      ) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      } else if (entry.method !== 0) {
        sliceStart = performance.now();
      }
    }
    const middleNames = [...files.keys()].filter((name) =>
      name.endsWith("_middle.json"),
    );
    if (middleNames.length !== 1) fail();
    const middleName = middleNames[0]!;
    const stem = middleName.slice(0, -"_middle.json".length);
    const middleBytes = files.get(middleName)!;
    const privateBytes = files.get(`${stem}_content_list_v2.json`);
    const markdownBytes = files.get(`${stem}.md`);
    if (
      !privateBytes ||
      !markdownBytes ||
      middleBytes.byteLength < 1 ||
      middleBytes.byteLength > MAX_JSON_ENTRY_BYTES ||
      privateBytes.byteLength < 1 ||
      privateBytes.byteLength > MAX_JSON_ENTRY_BYTES ||
      middleBytes.byteLength + privateBytes.byteLength > 32 * 1024 * 1024
    )
      fail();
    const converted = await runArchiveWorker(
      {
        middleBytes,
        privateBytes,
        markdownBytes,
        profile: options.profile,
        ...(options.page_count !== undefined
          ? { expectedPageCount: options.page_count }
          : {}),
      },
      options.signal,
    );
    const { pageCount, pageSizes, references, blockReferences, blocksBytes } =
      converted;
    const prefix = stem.slice(0, stem.lastIndexOf("/") + 1);
    const resources = await Promise.all(
      references.map(async (reference) => {
        const bytes = files.get(safePath(`${prefix}${reference}`));
        if (!bytes) fail();
        return {
          reference,
          content: await artifact(bytes, mediaType(reference)),
        };
      }),
    );
    const staged = {
      blocks: await artifact(blocksBytes, "application/json"),
      markdown: await artifact(markdownBytes, "text/markdown"),
      resources,
      private_content_list: await artifact(privateBytes, "application/json"),
    };
    await new TypeScriptParserArtifactRules().validate(
      staged,
      options.signal,
      blockReferences,
    );
    const input = parseRawParseInput({
      source_asset_id: options.source_asset_id,
      source_sha256: options.source_sha256,
      profile: options.profile,
      parser_version: `mineru-${MINERU_RELEASE}-${options.profile}/${MINERU_RAW_ARCHIVE_VERSION}`,
      model_identity: options.model_identity,
      parameters_sha256:
        options.parameters_sha256 ??
        hash(
          canonicalJsonBytes({
            adapter: MINERU_RAW_ARCHIVE_VERSION,
            release: MINERU_RELEASE,
            protocol: MINERU_PROTOCOL,
            profile: options.profile,
            model_identity: options.model_identity,
            fields: Object.fromEntries(fields),
          }),
        ),
      page_count: pageCount,
      page_sizes: pageSizes,
      blocks: staged.blocks.artifact,
      markdown: staged.markdown.artifact,
      resources: resources.map((r) => ({
        reference: r.reference,
        artifact: r.content.artifact,
      })),
      private_content_list: staged.private_content_list.artifact,
    });
    const result = await parseRawParse({
      ...input,
      ...(await rawParseIdentity(input)),
    });
    return { ...staged, result };
  } catch (error) {
    if (error instanceof ContractValidationError)
      throw new ParsingFailure("parser-structure");
    throw error;
  }
}
