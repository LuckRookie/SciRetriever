import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type { BrowserContext, Page, Route, WebSocketRoute } from "playwright";
import {
  messageYjsSyncStep1,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from "y-protocols/sync";
import * as Y from "yjs";
import {
  WRITING_CLOSE,
  WRITING_DOC,
  WRITING_SYNC,
  WRITING_TEXT_EXTENSIONS,
  parseWritingCite,
  parseWritingCreate,
  parseWritingFileOperation,
  parseWritingUpdate,
  writingPath,
  type WritingCompile,
  type WritingCompileStatus,
  type WritingErrorCode,
  type WritingManuscript,
  type WritingManuscriptSummary,
  type WritingPdfBox,
  type WritingProblem,
  type WritingSourcePlace,
  type WritingStatus,
} from "@sciretriever/contracts";

/**
 * The writing process in memory, for tests of the page (technical 11): real
 * Yjs documents and y-protocols over the page's own WebSocket, the HTTP
 * routes of section 6, and stands in for a server at a bad moment —
 * hold back “saved”, drop the line, refuse a paper. LaTeX is not run: a test
 * says how a compile ends.
 */
interface Manuscript {
  readonly id: string;
  title: string;
  main: string | null;
  engine: WritingManuscript["engine"];
  doc: Y.Doc;
  /** What `crash` comes back with: the document when saving was held. */
  disk: Uint8Array | null;
  readonly assets: Map<string, Buffer>;
  readonly lines: Set<Line>;
  compile: WritingCompileStatus;
  readonly pdfs: Map<string, Buffer>;
  pages: number | null;
  updated: string;
  deleted: string | null;
  missing: number;
}
interface Line {
  readonly socket: WebSocketRoute;
  received: number;
  stored: number;
}
class Refused extends Error {
  constructor(
    readonly code: WritingErrorCode,
    readonly status: number,
  ) {
    super(code);
  }
}
const fixture = (name: string) =>
  readFile(resolve("tests/fixtures/writing", name));
const isText = (path: string) =>
  (WRITING_TEXT_EXTENSIONS as readonly string[]).includes(
    path.slice(path.lastIndexOf(".") + 1).toLowerCase(),
  );
const message = (
  kind: number,
  write: (encoder: encoding.Encoder) => void,
): Buffer => {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, kind);
  write(encoder);
  return Buffer.from(encoding.toUint8Array(encoder));
};

export class WritingService {
  readonly manuscripts = new Map<string, Manuscript>();
  status: WritingStatus = {
    compile: {
      available: true,
      missing: [],
      engines: ["pdflatex", "xelatex", "lualatex"],
    },
  };
  private holdSaved = false;
  /** Nothing gets through: requests fail and lines close. */
  down = false;
  /** The login has ended: requests get 401 and lines close. */
  signedOut = false;
  /** Lines stay open and nothing is answered on them. */
  silent = false;
  /** Lines open and break at the first word, as when the disk is full. */
  breaks = false;
  /** When each line was opened. */
  readonly opened: number[] = [];
  /** What the next papers cited are refused with. */
  refuseCite: WritingErrorCode | null = null;
  place: readonly WritingPdfBox[] = [];
  source: WritingSourcePlace | null = null;
  compiles = 0;
  readonly requests: string[] = [];

  add(
    title: string,
    files: Record<string, string | Buffer>,
    more: Partial<
      Pick<Manuscript, "pages" | "updated" | "deleted" | "missing">
    > = {},
  ): Manuscript {
    const item: Manuscript = {
      id: randomUUID(),
      title,
      main: null,
      engine: null,
      doc: new Y.Doc(),
      disk: null,
      assets: new Map(),
      lines: new Set(),
      compile: { latest: null, pdf: null },
      pdfs: new Map(),
      pages: null,
      updated: new Date().toISOString(),
      deleted: null,
      missing: 0,
      ...more,
    };
    for (const [path, content] of Object.entries(files))
      this.put(item, path, content);
    this.pass(item);
    this.manuscripts.set(item.id, item);
    return item;
  }
  /** Every change goes to the other pages that are open. */
  private pass(item: Manuscript) {
    item.doc.on("update", (update: Uint8Array, origin: unknown) => {
      item.updated = new Date().toISOString();
      for (const line of item.lines)
        if (line !== origin)
          line.socket.send(
            message(WRITING_SYNC.sync, (encoder) =>
              writeUpdate(encoder, update),
            ),
          );
    });
  }
  /** The sample paper, its references and figures (`tests/fixtures/writing`). */
  async sample(
    title = "Edge states and energy gaps in graphene nanoribbons",
  ): Promise<Manuscript> {
    return this.add(title, {
      "main.tex": (await fixture("main.tex")).toString(),
      "refs.bib": (await fixture("refs.bib")).toString(),
      "figures/gap.pdf": await fixture("figures/gap.pdf"),
      "figures/lattice.pdf": await fixture("figures/lattice.pdf"),
    });
  }
  fileId(item: Manuscript, path: string): string {
    for (const [id, file] of this.files(item))
      if (file.get(WRITING_DOC.path) === path) return id;
    throw new Error(`no file ${path}`);
  }
  text(item: Manuscript, path: string): Y.Text {
    return this.files(item)
      .get(this.fileId(item, path))!
      .get(WRITING_DOC.text) as Y.Text;
  }
  files(item: Manuscript) {
    return item.doc.getMap<Y.Map<unknown>>(WRITING_DOC.files);
  }
  private put(item: Manuscript, path: string, content: string | Buffer) {
    const existing = [...this.files(item)].find(
      ([, file]) => file.get(WRITING_DOC.path) === path,
    )?.[0];
    const id = existing ?? randomUUID();
    item.doc.transact(() => {
      const file = this.files(item).get(id) ?? new Y.Map<unknown>();
      if (!existing) this.files(item).set(id, file);
      file.set(WRITING_DOC.path, path);
      if (isText(path)) {
        file.set(WRITING_DOC.kind, "text");
        file.set(WRITING_DOC.text, new Y.Text(content.toString()));
      } else {
        const bytes = Buffer.from(content);
        item.assets.set(id, bytes);
        file.set(WRITING_DOC.kind, "asset");
        file.set(
          WRITING_DOC.sha256,
          randomUUID().replaceAll("-", "").repeat(2),
        );
        file.set(WRITING_DOC.bytes, bytes.length);
      }
    });
    return id;
  }

  /** A compile ends: with a PDF, or with what went wrong. */
  compiled(
    item: Manuscript,
    end: { pdf: Buffer; pages: number } | { problems: WritingProblem[] },
    at = new Date().toISOString(),
  ) {
    const latest: WritingCompile = {
      compile_id: randomUUID(),
      state: "pdf" in end ? "succeeded" : "failed",
      engine: item.engine ?? "pdflatex",
      started_at: at,
      finished_at: at,
      problems: "problems" in end ? end.problems : [],
    };
    if ("pdf" in end) {
      item.pdfs.set(latest.compile_id, end.pdf);
      item.pages = end.pages;
    }
    this.say(item, {
      latest,
      pdf:
        "pdf" in end
          ? {
              compile_id: latest.compile_id,
              at,
              pages: end.pages,
              bytes: end.pdf.length,
            }
          : item.compile.pdf,
    });
  }
  say(item: Manuscript, compile: WritingCompileStatus) {
    item.compile = compile;
    for (const line of item.lines) this.sayTo(line, item);
  }
  private sayTo(line: Line, item: Manuscript) {
    line.socket.send(
      message(WRITING_SYNC.compile, (encoder) =>
        encoding.writeVarString(encoder, JSON.stringify(item.compile)),
      ),
    );
  }
  /** Changes are taken and passed on, but none reaches the disk. */
  hold(item: Manuscript) {
    this.holdSaved = true;
    item.disk = Y.encodeStateAsUpdate(item.doc);
  }
  /** The process ends and starts again, with what was on disk. */
  async crash(item: Manuscript) {
    const lines = [...item.lines];
    item.lines.clear();
    item.doc = new Y.Doc();
    Y.applyUpdate(item.doc, item.disk!);
    this.pass(item);
    this.holdSaved = false;
    for (const line of lines) await line.socket.close({ code: 1011 });
  }
  private saved(line: Line, item: Manuscript) {
    if (this.holdSaved) return;
    line.stored = line.received;
    line.socket.send(
      message(WRITING_SYNC.saved, (encoder) => {
        encoding.writeVarUint(encoder, line.stored);
        encoding.writeVarUint8Array(encoder, Y.encodeStateVector(item.doc));
      }),
    );
  }
  async setDown(down: boolean) {
    this.down = down;
    if (down)
      for (const item of this.manuscripts.values())
        for (const line of [...item.lines]) {
          item.lines.delete(line);
          await line.socket.close({ code: 1011 });
        }
  }

  /** The process refuses what these pages sent. */
  async refuse(item: Manuscript) {
    for (const line of [...item.lines])
      await line.socket.close({ code: WRITING_CLOSE.invalid });
  }

  private connect(socket: WebSocketRoute) {
    this.opened.push(Date.now());
    const id = /manuscripts\/([^/]+)\/sync/u.exec(socket.url())![1]!,
      item = this.manuscripts.get(id);
    if (this.down || this.signedOut) return void socket.close({ code: 1011 });
    if (!item || item.deleted)
      return void socket.close({ code: WRITING_CLOSE.gone });
    const line: Line = { socket, received: 0, stored: 0 };
    item.lines.add(line);
    socket.onClose(() => void item.lines.delete(line));
    socket.onMessage((data) => {
      if (this.down || this.silent || !item.lines.has(line)) return;
      if (this.breaks) return void socket.close({ code: 1011 });
      const decoder = decoding.createDecoder(new Uint8Array(Buffer.from(data)));
      if (decoding.readVarUint(decoder) !== WRITING_SYNC.sync) return;
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, WRITING_SYNC.sync);
      const type = readSyncMessage(decoder, reply, item.doc, line);
      if (type === messageYjsSyncStep1)
        return socket.send(Buffer.from(encoding.toUint8Array(reply)));
      const { store } = item.doc;
      if (store.pendingStructs || store.pendingDs) {
        // Built on changes that never came, as the process judges it.
        store.pendingStructs = store.pendingDs = null;
        return void socket.close({ code: WRITING_CLOSE.invalid });
      }
      line.received++;
      this.saved(line, item);
    });
    socket.send(
      message(WRITING_SYNC.sync, (encoder) =>
        writeSyncStep1(encoder, item.doc),
      ),
    );
    this.sayTo(line, item);
  }

  private summary(item: Manuscript): WritingManuscriptSummary {
    const texts = [...this.files(item).values()].flatMap((file) =>
      String(file.get(WRITING_DOC.path)).endsWith(".tex")
        ? [String(file.get(WRITING_DOC.text))]
        : [],
    );
    const cited = new Set(
      texts
        .flatMap((text) => [...text.matchAll(/\\cite\{([^}]*)\}/gu)])
        .flatMap((match) => match[1]!.split(",")),
    );
    return {
      manuscript_id: item.id,
      title: item.title,
      role: "owner",
      members: [{ account_id: "a", display_name: "甲", role: "owner" }],
      created_at: item.updated,
      updated_at: item.updated,
      updated_by: "甲",
      pages: item.pages,
      cited: cited.size,
      missing_citations: item.missing,
      deleted_at: item.deleted,
    };
  }
  private whole(item: Manuscript): WritingManuscript {
    const files = [...this.files(item)].map(([file_id, file]) => ({
      file_id,
      path: String(file.get(WRITING_DOC.path)),
      kind: file.get(WRITING_DOC.kind) as "text" | "asset",
      sha256: (file.get(WRITING_DOC.sha256) as string) ?? null,
      bytes: (file.get(WRITING_DOC.bytes) as number) ?? 0,
    }));
    return {
      ...this.summary(item),
      main_file:
        item.main ??
        files.find((file) => file.path === "main.tex")?.file_id ??
        null,
      engine: item.engine,
      files,
    };
  }
  private cite(item: Manuscript, bibtex: string) {
    if (this.refuseCite) throw new Refused(this.refuseCite, 400);
    const field = (name: string) =>
      new RegExp(`${name}\\s*=\\s*\\{+([^}]*)`, "iu").exec(bibtex)?.[1] ?? "";
    const surname = field("author")
        .split(/,| and /u)[0]!
        .trim()
        .split(" ")
        .at(-1),
      key = `${surname}${field("year")}`;
    const bib = [...this.files(item).values()].find((file) =>
      String(file.get(WRITING_DOC.path)).endsWith(".bib"),
    );
    const bib_file = String(bib?.get(WRITING_DOC.path) ?? "refs.bib");
    if (!bib) this.put(item, bib_file, "");
    const text = this.text(item, bib_file),
      added = !text.toString().includes(`{${key},`);
    if (added)
      text.insert(
        text.length,
        `\n${bibtex.trim().replace(/\{[^,]*,/u, `{${key},`)}\n`,
      );
    return { key, added, bib_file };
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname.replace("/api/writing", ""),
      method = request.method();
    this.requests.push(`${method} ${path}${url.search}`);
    if (this.down) return route.abort("connectionrefused");
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, json: body });
    if (this.signedOut) return json({ code: "login-required" }, 401);
    const bytes = (body: Buffer, contentType: string) =>
      route.fulfill({ body, contentType });
    if (path === "/status") return json(this.status);
    if (path === "/manuscripts" && method === "GET") {
      const deleted = url.searchParams.get("deleted") === "1";
      return json({
        manuscripts: [...this.manuscripts.values()]
          .filter((item) => !!item.deleted === deleted)
          .sort((a, b) => b.updated.localeCompare(a.updated))
          .map((item) => this.summary(item)),
      });
    }
    if (path === "/manuscripts") {
      const { title, template } = parseWritingCreate(request.postDataJSON());
      const text =
        template === "blank"
          ? "\\documentclass{article}\n\\begin{document}\n\n\\end{document}\n"
          : (await fixture("main.tex")).toString();
      return json(this.whole(this.add(title, { "main.tex": text })), 201);
    }
    if (path === "/manuscripts/import") {
      const item = await this.sample(url.searchParams.get("title")!);
      return json(
        {
          manuscript: this.whole(item),
          skipped: [
            { path: "main.aux", reason: "build-product" },
            { path: ".latexmkrc", reason: "hidden" },
          ],
        },
        201,
      );
    }
    const [, id, rest = ""] = /^\/manuscripts\/([^/]+)(.*)$/u.exec(path)!,
      item = this.manuscripts.get(id!);
    if (!item || (item.deleted && rest !== "/restore"))
      throw new Refused("writing-not-found", 404);
    if (rest === "") {
      if (method === "POST") {
        const change = parseWritingUpdate(request.postDataJSON());
        if (change.title) item.title = change.title;
        if (change.main_file) item.main = change.main_file;
        if (change.engine !== undefined) item.engine = change.engine;
      }
      return json(this.whole(item));
    }
    if (rest === "/delete" || rest === "/restore") {
      item.deleted = rest === "/delete" ? new Date().toISOString() : null;
      return json(this.summary(item));
    }
    if (rest === "/export")
      return bytes(
        Buffer.from("PK\u0005\u0006".padEnd(22, "\0")),
        "application/zip",
      );
    if (rest === "/files" && method === "PUT") {
      const wanted = writingPath(url.searchParams.get("path"));
      if (!wanted) throw new Refused("writing-path-invalid", 400);
      const file = this.put(item, wanted, request.postDataBuffer()!);
      return json(this.whole(item).files.find((one) => one.file_id === file));
    }
    if (rest === "/files") {
      this.change(item, parseWritingFileOperation(request.postDataJSON()));
      return json(this.whole(item));
    }
    if (rest.startsWith("/files/"))
      return bytes(
        item.assets.get(rest.slice(7)) ?? Buffer.from(""),
        "application/octet-stream",
      );
    if (rest === "/cite")
      return json(
        this.cite(item, parseWritingCite(request.postDataJSON()).bibtex),
      );
    if (rest === "/compile") {
      if (method === "POST") this.compiles++;
      return json(item.compile);
    }
    if (rest.startsWith("/pdf/"))
      return bytes(item.pdfs.get(rest.slice(5))!, "application/pdf");
    if (rest === "/place") return json({ boxes: this.place });
    if (rest === "/source") return json({ place: this.source });
    throw new Error(`no route ${method} ${path}`);
  }
  private change(
    item: Manuscript,
    operation: ReturnType<typeof parseWritingFileOperation>,
  ) {
    const taken = (path: string) =>
      [...this.files(item).values()].some(
        (file) => file.get(WRITING_DOC.path) === path,
      );
    switch (operation.operation) {
      case "create":
        if (!isText(operation.path))
          throw new Refused("writing-path-invalid", 400);
        if (taken(operation.path)) throw new Refused("writing-path-taken", 409);
        this.put(item, operation.path, "");
        return;
      case "rename":
        if (taken(operation.path)) throw new Refused("writing-path-taken", 409);
        this.files(item)
          .get(operation.file_id)!
          .set(WRITING_DOC.path, operation.path);
        return;
      case "delete":
        this.files(item).delete(operation.file_id);
        return;
      case "rename-folder":
      case "delete-folder": {
        const from =
          operation.operation === "delete-folder"
            ? operation.path
            : operation.from;
        for (const [id, file] of [...this.files(item)]) {
          const path = String(file.get(WRITING_DOC.path));
          if (!path.startsWith(`${from}/`)) continue;
          if (operation.operation === "delete-folder")
            this.files(item).delete(id);
          else
            file.set(WRITING_DOC.path, operation.to + path.slice(from.length));
        }
      }
    }
  }

  /** The page talks to this service, and is told that it is there. */
  async serve(page: Page | BrowserContext): Promise<void> {
    await page.route("**/auth/status", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...((await response.json()) as object),
          actor: "account:a/web-session:1",
          accounts: true,
          writing: true,
        },
      });
    });
    await page.route(/\/api\/writing\//u, (route) =>
      this.answer(route).catch((error: unknown) =>
        error instanceof Refused
          ? route.fulfill({ status: error.status, json: { code: error.code } })
          : Promise.reject(error),
      ),
    );
    await page.routeWebSocket(/\/api\/writing\/.*\/sync/u, (socket) =>
      this.connect(socket),
    );
  }
}
