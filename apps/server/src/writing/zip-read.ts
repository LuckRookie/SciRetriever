import { open, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";
import { WritingError } from "./errors.js";

/**
 * Reading a zip by its central directory, which alone says what is encrypted
 * and what is a link; fflate, which writes ours, passes over both. Entries are
 * streamed, so that an archive never has to fit in memory.
 */
export interface ZipEntry {
  readonly name: string;
  readonly link: boolean;
  /** As declared; more than this is never unpacked. */
  readonly bytes: number;
}
interface Located extends ZipEntry {
  readonly method: number;
  readonly crc: number;
  readonly packed: number;
  readonly at: number;
}

const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const invalid = (cause?: unknown) =>
  new WritingError("writing-archive-invalid", { cause });

function entryName(raw: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    // What Chinese Windows writes without saying so.
    return new TextDecoder("gb18030").decode(raw);
  }
}

export class ZipReader {
  private constructor(
    private readonly file: FileHandle,
    private readonly located: readonly Located[],
  ) {}

  static async open(path: string): Promise<ZipReader> {
    const file = await open(path, "r");
    try {
      return new ZipReader(file, await directory(file));
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  get entries(): readonly ZipEntry[] {
    return this.located;
  }

  close(): Promise<void> {
    return this.file.close();
  }

  /** The content of one entry; it ends in an error when it is not what the directory says. */
  async *read(entry: ZipEntry): AsyncGenerator<Uint8Array> {
    const { at, packed, method, crc } = entry as Located;
    const header = await bytesAt(this.file, at, 30);
    if (header.readUInt32LE(0) !== 0x04034b50) throw invalid();
    const start = at + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (!packed) {
      if (entry.bytes || crc) throw invalid();
      return;
    }
    const raw = chunksAt(this.file, start, packed);
    const content: AsyncIterable<Uint8Array> =
      method === 0 ? raw : pipeline(raw, createInflateRaw(), () => undefined);
    let bytes = 0;
    let sum = 0;
    try {
      for await (const chunk of content) {
        bytes += chunk.length;
        if (bytes > entry.bytes) throw invalid();
        sum = crc32(chunk, sum);
        yield chunk;
      }
    } catch (error) {
      throw error instanceof WritingError ? error : invalid(error);
    }
    if (bytes !== entry.bytes || sum !== crc) throw invalid();
  }
}

async function bytesAt(
  file: FileHandle,
  at: number,
  length: number,
): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(
    Buffer.alloc(length),
    0,
    length,
    at,
  );
  if (bytesRead !== length) throw invalid();
  return buffer;
}

// A read stream would close the file with itself.
async function* chunksAt(
  file: FileHandle,
  start: number,
  length: number,
): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < length; at += 65_536)
    yield await bytesAt(file, start + at, Math.min(65_536, length - at));
}

async function directory(file: FileHandle): Promise<readonly Located[]> {
  const { size } = await file.stat();
  const length = Math.min(size, 65_557);
  const tail = await bytesAt(file, size - length, length);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > length) throw invalid();
  const count = tail.readUInt16LE(end + 10);
  const bytes = tail.readUInt32LE(end + 12);
  const start = tail.readUInt32LE(end + 16);
  if (bytes > MAX_DIRECTORY_BYTES || start + bytes > size - length + end)
    throw invalid();
  const table = await bytesAt(file, start, bytes);
  const entries: Located[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes || table.readUInt32LE(at) !== 0x02014b50)
      throw invalid();
    const flags = table.readUInt16LE(at + 8);
    const method = table.readUInt16LE(at + 10);
    const name = at + 46;
    const next =
      name +
      table.readUInt16LE(at + 28) +
      table.readUInt16LE(at + 30) +
      table.readUInt16LE(at + 32);
    // Bit 0: encrypted.
    if (next > bytes || flags & 1 || (method !== 0 && method !== 8))
      throw invalid();
    const unix = table.readUInt8(at + 5) === 3;
    const type = (table.readUInt32LE(at + 38) >>> 28) & 0xf;
    entries.push({
      name: entryName(table.subarray(name, name + table.readUInt16LE(at + 28))),
      // Of the kinds Unix knows, only files (8) and folders (4) are none.
      link: unix && ![0, 4, 8].includes(type),
      method,
      crc: table.readUInt32LE(at + 16),
      packed: table.readUInt32LE(at + 20),
      bytes: table.readUInt32LE(at + 24),
      at: table.readUInt32LE(at + 42),
    });
    at = next;
  }
  return entries;
}
