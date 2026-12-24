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
  parseWritingMember,
  parseWritingNote,
  parseWritingNoteOperation,
  parseWritingRestore,
  parseWritingUpdate,
  parseWritingVersionName,
  parseWritingWithdraw,
  type WritingErrorCode,
  type WritingManuscriptList,
  type WritingNotes,
  type WritingPdfPlace,
  type WritingSourceAnswer,
  type WritingStatus,
} from "@sciretriever/contracts";
import { createLogger } from "../logging/index.js";
import { decodePortalHeaderValue } from "../workbench/access.js";
import { byteRange } from "../workbench/conditional-bytes.js";
import { contentDisposition } from "../workbench/content-disposition.js";
import { PORTAL_PERSON_NAME_HEADER } from "../workbench/portal-proxy.js";
import { writeArchive } from "./archive.js";
import type { Agents } from "./agents.js";
import type { AssetFiles } from "./assets.js";
import type { Compiling } from "./compiling.js";
import type { ManuscriptFile } from "./document.js";
import { WritingError } from "./errors.js";
import type { History } from "./history.js";
import type { Manuscripts } from "./manuscripts.js";
import type { Writer } from "./note-store.js";
import type { Notes } from "./notes.js";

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
  readonly history: History;
  readonly notes: Notes;
  readonly agents: Agents;
  readonly assets: AssetFiles;
}

interface Call {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly who: Writer;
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
  who: Writer,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://writing");
    const call: Call = {
      request,
      response,
      url,
      who,
      account: who.account_id,
    };
    const parts = url.pathname.replace(/^\/api\/writing\//u, "").split("/");
    // An Agent has these paths alone, and nobody else has them.
    if (parts[0] === "agent" || who.agent !== null) {
      if (parts[0] !== "agent" || who.agent === null)
        throw new WritingError("writing-not-found");
      const { agent, account_id } = who;
      const [, ...path] = parts;
      send(
        response,
        200,
        await services.agents.answer(
          { account_id, agent },
          `${request.method}`,
          path,
          () => json(request),
        ),
      );
      return;
    }
    const handled =
      parts[0] === "manuscripts" && parts[1] && parts[1] !== "import"
        ? await oneManuscript(services, call, parts[1], parts.slice(2))
        : parts[0] === "accounts"
          ? ofAccount(services, call, parts.slice(1))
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
  const { manuscripts, compiling, notes } = services;
  const { request, response, url, who, account } = call;
  const answer = (value: unknown) => {
    send(response, 200, value);
    return true;
  };
  const [what = "", which] = rest;
  if (what === "history") return ofHistory(services, call, id, rest.slice(1));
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
      await sendFile(
        services,
        response,
        manuscripts.readFile(account, id, which!),
      );
      return true;
    case "PUT members/*":
      manuscripts.role(account, id);
      return answer(
        manuscripts.setMember(
          account,
          id,
          { account_id: which!, display_name: nameOfPerson(request) },
          parseWritingMember(await json(request)).role,
        ),
      );
    case "DELETE members/*":
      return answer(manuscripts.removeMember(account, id, which!) ?? {});
    case "POST cite":
      return answer(
        manuscripts.cite(
          account,
          id,
          parseWritingCite(await json(request)).bibtex,
        ),
      );
    case "GET notes":
      return answer({
        notes: notes.list(account, id),
      } satisfies WritingNotes);
    case "POST notes":
      manuscripts.toNote(account, id);
      return answer(notes.add(who, id, parseWritingNote(await json(request))));
    case "POST notes/*":
      manuscripts.toNote(account, id);
      if (which === "withdraw")
        return answer(
          notes.withdraw(
            account,
            id,
            parseWritingWithdraw(await json(request)),
          ),
        );
      return answer(
        notes.change(
          who,
          id,
          which!,
          parseWritingNoteOperation(await json(request)),
        ),
      );
    case "DELETE notes/*":
      notes.remove(who, id, which!);
      return answer({});
    case "GET compile":
      manuscripts.role(account, id);
      return answer(compiling.status(id));
    case "POST compile":
      manuscripts.role(account, id);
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

/** Another account's, for an administrator: the portal lets nobody else come here. */
function ofAccount(
  { manuscripts }: WritingServices,
  { request, response }: Call,
  [owner, what, id, change, to, ...more]: readonly string[],
): boolean {
  if (!owner || what !== "manuscripts" || more.length) return false;
  if (request.method === "PUT" && id && change === "owner" && to)
    manuscripts.handOver(owner, id, {
      account_id: to,
      display_name: nameOfPerson(request),
    });
  else if (request.method !== "GET" || id !== undefined) return false;
  send(response, 200, manuscripts.owned(owner));
  return true;
}

/** Whom the request is about: the portal says so only of an account in use. */
function nameOfPerson(request: IncomingMessage): string {
  const name = request.headers[PORTAL_PERSON_NAME_HEADER];
  if (typeof name !== "string")
    throw new WritingError("writing-person-not-found");
  return decodePortalHeaderValue(name);
}

async function ofHistory(
  services: WritingServices,
  { request, response, url, account }: Call,
  id: string,
  rest: readonly string[],
): Promise<boolean> {
  const { manuscripts, history } = services;
  manuscripts.role(account, id);
  const [first = "", what = "", fileId, more] = rest;
  if (more !== undefined) return false;
  const version = Number(first);
  switch (
    `${request.method} ${Number.isInteger(version) ? "version" : first}/${what}`
  ) {
    case "GET version/":
      if (first) return false;
      send(response, 200, await history.list(id));
      return true;
    case "GET changes/":
      send(
        response,
        200,
        await history.changes(id, numberIn(url, "from"), numberIn(url, "to")),
      );
      return true;
    case "GET version/files":
      if (!fileId) return false;
      await sendFile(services, response, history.file(id, version, fileId));
      return true;
    case "POST version/": {
      const { name } = parseWritingVersionName(await json(request));
      // What they may do may have changed while it came.
      manuscripts.toWrite(account, id);
      send(response, 200, history.name(id, version, name));
      return true;
    }
    case "POST version/restore":
      manuscripts.toWrite(account, id);
      await history.restore(
        account,
        id,
        version,
        parseWritingRestore(await json(request)),
        () => manuscripts.toWrite(account, id),
      );
      send(response, 200, manuscripts.read(account, id));
      return true;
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
  { assets }: WritingServices,
  response: ServerResponse,
  file: ManuscriptFile,
): Promise<void> {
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
