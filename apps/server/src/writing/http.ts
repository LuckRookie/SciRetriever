import { once } from "node:events";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  ContractValidationError,
  WRITING_LIMITS,
  parseStrictJsonObject,
  parseWritingCite,
  parseWritingCreate,
  parseWritingFileOperation,
  parseWritingUpdate,
  type WritingErrorCode,
  type WritingManuscriptList,
  type WritingPdfPlace,
  type WritingSourceAnswer,
  type WritingStatus,
} from "@sciretriever/contracts";
import { createLogger } from "../logging/index.js";
import { byteRange } from "../workbench/conditional-bytes.js";
import { contentDisposition } from "../workbench/content-disposition.js";
import { writeArchive } from "./archive.js";
import type { AssetFiles } from "./assets.js";
import type { Compiling } from "./compiling.js";
import { WritingError } from "./errors.js";
import type { Manuscripts } from "./manuscripts.js";

const log = createLogger("writing.http");

const JSON_BYTES = 512 * 1024;
/** A zip of files that do not shrink, and its directory. */
const ARCHIVE_BYTES = WRITING_LIMITS.manuscript_bytes + 16 * 1024 * 1024;

const TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

export interface WritingServices {
  readonly manuscripts: Manuscripts;
  readonly compiling: Compiling;
  readonly assets: AssetFiles;
}

interface Call {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly account: string;
}

function send(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

async function json(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > JSON_BYTES) throw new WritingError("writing-too-large");
    chunks.push(chunk);
  }
  try {
    return parseStrictJsonObject(Buffer.concat(chunks));
  } catch (error) {
    throw new WritingError("writing-input-invalid", { cause: error });
  }
}

function numberIn(url: URL, name: string): number {
  const value = url.searchParams.get(name);
  const number = Number(value);
  if (!value || !Number.isFinite(number) || number < 0 || number > 1e7)
    throw new WritingError("writing-input-invalid");
  return number;
}

/** Answers one request; every failure becomes a code the page knows. */
export async function handleWriting(
  services: WritingServices,
  request: IncomingMessage,
  response: ServerResponse,
  account: string,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://writing");
    const call: Call = { request, response, url, account };
    const parts = url.pathname.replace(/^\/api\/writing\//u, "").split("/");
    const handled =
      parts[0] === "manuscripts" && parts[1] && parts[1] !== "import"
        ? await oneManuscript(services, call, parts[1], parts.slice(2))
        : await allManuscripts(services, call, parts);
    if (!handled) throw new WritingError("writing-not-found");
  } catch (error) {
    // What is still coming is read to its end, or the answer would be lost.
    request.resume();
    if (response.headersSent) response.destroy();
    else sendError(response, error);
  }
}

export function sendError(response: ServerResponse, error: unknown): void {
  const known =
    error instanceof WritingError
      ? error
      : new WritingError(
          error instanceof ContractValidationError
            ? "writing-input-invalid"
            : "writing-unavailable",
          { cause: error },
        );
  if (known.code === "writing-unavailable")
    log.error("request-failed", {
      code: (error as { code?: string }).code ?? "unknown",
    });
  send(response, known.status, { code: known.code satisfies WritingErrorCode });
}

async function allManuscripts(
  { manuscripts, compiling, assets }: WritingServices,
  { request, response, url, account }: Call,
  parts: readonly string[],
): Promise<boolean> {
  switch (`${request.method} ${parts.join("/")}`) {
    case "GET status":
      send(response, 200, {
        compile: await compiling.probe(),
      } satisfies WritingStatus);
      return true;
    case "GET manuscripts":
      send(response, 200, {
        manuscripts: await manuscripts.list(
          account,
          url.searchParams.get("deleted") === "1",
        ),
      } satisfies WritingManuscriptList);
      return true;
    case "POST manuscripts":
      send(
        response,
        201,
        manuscripts.create(account, parseWritingCreate(await json(request))),
      );
      return true;
    case "POST manuscripts/import": {
      const received = await assets.receive(request, ARCHIVE_BYTES);
      try {
        send(
          response,
          201,
          await manuscripts.import(
            account,
            url.searchParams.get("title") ?? "",
            received.path,
          ),
        );
      } finally {
        await assets.discard(received);
      }
      return true;
    }
    default:
      return false;
  }
}

async function oneManuscript(
  services: WritingServices,
  call: Call,
  id: string,
  rest: readonly string[],
): Promise<boolean> {
  const { manuscripts, compiling } = services;
  const { request, response, url, account } = call;
  const answer = (value: unknown) => {
    send(response, 200, value);
    return true;
  };
  const [what = "", which] = rest;
  if (rest.length > 2) return false;
  switch (`${request.method} ${what}${which === undefined ? "" : "/*"}`) {
    case "GET ":
      return answer(manuscripts.read(account, id));
    case "POST ":
      return answer(
        manuscripts.update(
          account,
          id,
          parseWritingUpdate(await json(request)),
        ),
      );
    case "POST delete":
      return answer(manuscripts.delete(account, id));
    case "POST restore":
      return answer(manuscripts.restore(account, id));
    case "GET export":
      await sendExport(services, call, id);
      return true;
    case "POST files":
      return answer(
        manuscripts.changeFiles(
          account,
          id,
          parseWritingFileOperation(await json(request)),
        ),
      );
    case "PUT files":
      return answer(
        await manuscripts.upload(
          account,
          id,
          url.searchParams.get("path") ?? "",
          request,
        ),
      );
    case "GET files/*":
      await sendFile(services, call, id, which!);
      return true;
    case "POST cite":
      return answer(
        manuscripts.cite(
          account,
          id,
          parseWritingCite(await json(request)).bibtex,
        ),
      );
    case "GET compile":
      manuscripts.role(account, id);
      return answer(compiling.status(id));
    case "POST compile":
      if (!manuscripts.canWrite(account, id))
        throw new WritingError("writing-forbidden");
      await compiling.now(id);
      return answer(compiling.status(id));
    case "GET pdf/*":
      manuscripts.role(account, id);
      await sendPdf(call, compiling.pdf(id, which!));
      return true;
    case "GET place":
      manuscripts.role(account, id);
      return answer({
        boxes: await compiling.place(
          id,
          url.searchParams.get("compile_id") ?? "",
          url.searchParams.get("file_id") ?? "",
          numberIn(url, "line"),
        ),
      } satisfies WritingPdfPlace);
    case "GET source":
      manuscripts.role(account, id);
      return answer({
        place: await compiling.source(
          id,
          url.searchParams.get("compile_id") ?? "",
          numberIn(url, "page"),
          numberIn(url, "x"),
          numberIn(url, "y"),
        ),
      } satisfies WritingSourceAnswer);
    default:
      return false;
  }
}

/** A stored file, never what a link in its place points to. */
async function ours(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (stat.isFile()) return { file, size: stat.size };
    await file.close();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ELOOP") throw error;
  }
  throw new WritingError("writing-not-found");
}

async function sendFile(
  { manuscripts, assets }: WritingServices,
  { response, account }: Call,
  id: string,
  fileId: string,
): Promise<void> {
  const file = manuscripts.readFile(account, id, fileId);
  const name = file.path.split("/").at(-1)!;
  // Someone's SVG or HTML must not run as a page of this service.
  const headers = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Content-Disposition": contentDisposition("attachment", name),
  };
  if (file.kind === "text") {
    const body = Buffer.from(file.text);
    response.writeHead(200, {
      ...headers,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": body.length,
    });
    response.end(body);
    return;
  }
  const { file: bytes, size } = await ours(assets.path(file.sha256));
  response.writeHead(200, {
    ...headers,
    "Content-Type":
      TYPES[name.split(".").at(-1)!.toLowerCase()] ??
      "application/octet-stream",
    "Content-Length": size,
  });
  await pipeline(bytes.createReadStream(), response);
}

async function sendPdf(
  { request, response }: Call,
  path: string,
): Promise<void> {
  const { file, size } = await ours(path);
  const range = byteRange(request.headers.range, size);
  if (range === "unsatisfiable") {
    await file.close();
    response.writeHead(416, { "Content-Range": `bytes */${size}` });
    response.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  response.writeHead(range ? 206 : 200, {
    "Content-Type": "application/pdf",
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=86400, immutable",
    // Whoever signs in next in the same browser does not get it from there.
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
    ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
  });
  await pipeline(file.createReadStream({ start, end }), response);
}

async function sendExport(
  { manuscripts, assets }: WritingServices,
  { response, account }: Call,
  id: string,
): Promise<void> {
  const { title, files, bbl } = manuscripts.exported(account, id);
  // Opened now: a compile that ends meanwhile removes it.
  const made =
    bbl &&
    (await ours(bbl.source).then(
      ({ file }) => file,
      () => null,
    ));
  async function* bytes(from: string | FileHandle) {
    const file = typeof from === "string" ? (await ours(from)).file : from;
    yield* file.createReadStream() as AsyncIterable<Buffer>;
  }
  response.writeHead(200, {
    "Content-Type": "application/zip",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": contentDisposition(
      "attachment",
      `${title.replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ").trim() || "manuscript"}.zip`,
    ),
  });
  const gone = new AbortController();
  response.once("close", () => gone.abort());
  try {
    await writeArchive(
      [
        ...files.map((file) => ({
          path: file.path,
          content:
            file.kind === "text" ? file.text : bytes(assets.path(file.sha256)),
        })),
        ...(bbl && made ? [{ path: bbl.path, content: bytes(made) }] : []),
      ],
      async (chunk) => {
        gone.signal.throwIfAborted();
        if (!response.write(chunk))
          await once(response, "drain", { signal: gone.signal });
      },
    );
  } finally {
    await made?.close();
  }
  response.end();
}
