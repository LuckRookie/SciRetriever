import { parentPort, workerData } from "node:worker_threads";
import {
  canonicalJsonBytes,
  parseStrictJsonObject,
  type RawParseProfile,
} from "@sciretriever/contracts";

const { ParsingFailure }: typeof import("../../ports.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts") ? "../../ports.ts" : "../../ports.js",
    import.meta.url,
  ).href
);
const {
  parserMarkdownReferences,
}: typeof import("../../markdown-resources.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "../../markdown-resources.ts"
      : "../../markdown-resources.js",
    import.meta.url,
  ).href
);
const { convertMinerUContentList }: typeof import("./content-list.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./content-list.ts"
        : "./content-list.js",
      import.meta.url,
    ).href
  );

function fail(): never {
  throw new ParsingFailure("parser-structure");
}

function text(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail();
  }
}

function strictJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength < 1 || bytes.byteLength > 16 * 1024 * 1024) fail();
  try {
    return parseStrictJsonObject(
      Buffer.concat([
        Buffer.from('{"value":'),
        Buffer.from(bytes),
        Buffer.from("}"),
      ]),
    ).value;
  } catch {
    fail();
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}

const input = workerData as {
  readonly middleBytes: Uint8Array;
  readonly privateBytes: Uint8Array;
  readonly markdownBytes: Uint8Array;
  readonly profile: RawParseProfile;
  readonly expectedPageCount?: number;
};

try {
  const middle = record(strictJson(input.middleBytes));
  if (
    middle._backend !== (input.profile === "pipeline" ? "pipeline" : "vlm") ||
    !Array.isArray(middle.pdf_info)
  )
    fail();
  const pageCount = middle.pdf_info.length;
  if (
    pageCount < 1 ||
    pageCount > 10000 ||
    (input.expectedPageCount !== undefined &&
      input.expectedPageCount !== pageCount)
  )
    fail();
  const pageSizes = middle.pdf_info.map(
    (v, index): readonly [number, number] => {
      const p = record(v);
      if (
        p.page_idx !== index ||
        !Array.isArray(p.page_size) ||
        p.page_size.length !== 2 ||
        p.page_size.some(
          (n) => typeof n !== "number" || !Number.isFinite(n) || n <= 0,
        )
      )
        fail();
      return [p.page_size[0] as number, p.page_size[1] as number];
    },
  );
  const converted = convertMinerUContentList(
    strictJson(input.privateBytes),
    pageCount,
  );
  const markdown = text(input.markdownBytes);
  if (!markdown.trim()) fail();
  const references = [
    ...new Set([
      ...parserMarkdownReferences(markdown),
      ...converted.references,
    ]),
  ].sort();
  const blocksBytes = canonicalJsonBytes(converted.blocks);
  const transferable =
    blocksBytes.buffer instanceof ArrayBuffer &&
    blocksBytes.byteOffset === 0 &&
    blocksBytes.byteLength === blocksBytes.buffer.byteLength
      ? blocksBytes
      : new Uint8Array(blocksBytes);
  parentPort?.postMessage(
    {
      ok: true,
      pageCount,
      pageSizes,
      blockReferences: converted.references,
      references,
      blocksBytes: transferable,
    },
    transferable.buffer instanceof ArrayBuffer ? [transferable.buffer] : [],
  );
} catch (error) {
  if (error instanceof ParsingFailure) {
    parentPort?.postMessage({
      ok: false,
      code: error.code,
      ...(error.source_type !== undefined
        ? { source_type: error.source_type }
        : {}),
    });
  } else {
    parentPort?.postMessage({ ok: false, code: "parser-structure" });
  }
}
