import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type {
  BrowserContext,
  Page,
  Request,
  Route,
  WebSocketRoute,
} from "playwright";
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
  parseWritingMember,
  parseWritingRestore,
  parseWritingUpdate,
  parseWritingVersionName,
  writingPath,
  type WritingCompile,
  type WritingCompileStatus,
  type WritingErrorCode,
  type WritingFileChange,
  type WritingManuscript,
  type WritingManuscriptSummary,
  type WritingMember,
  type WritingPdfBox,
  type WritingPerson,
  type WritingProblem,
  type WritingRestoreRequest,
  type WritingSourcePlace,
  type WritingStatus,
  type WritingVersion,
} from "@sciretriever/contracts";
import { NotesInMemory } from "./writing-notes-fixture.js";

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
  agents: boolean;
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
  /** In the order they joined; “甲” alone unless a test says more. */
  members: WritingMember[];
  /** Newest first, as a test writes them; the changes by “from-to”. */
  versions: WritingVersion[];
  changes: Record<string, readonly WritingFileChange[]>;
  /** An asset as a version had it, by “version/file id”. */
  readonly kept: Map<string, Buffer>;
  readonly notes: NotesInMemory;
}
interface Line {
  readonly socket: WebSocketRoute;
  readonly account: string;
  /** The page's Yjs client and its last cursor, once it has said them. */
  client: number | null;
  cursor: Buffer | null;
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
  /** Everyone with an account here. */
  people: WritingPerson[] = [{ account_id: "a", display_name: "甲" }];
  /** Another account signed in in the browser of this one. */
  readonly signedInAs = new Map<string, string>();
  /** What the next restore is refused with. */
  refuseRestore: WritingErrorCode | null = null;
  readonly restores: ({ version: number } & WritingRestoreRequest)[] = [];
  /** What the next papers cited are refused with. */
  refuseCite: WritingErrorCode | null = null;
  /** What changes of the title, engine and Agents are refused with. */
  refuseUpdate: WritingErrorCode | null = null;
  place: readonly WritingPdfBox[] = [];
  source: WritingSourcePlace | null = null;
  compiles = 0;
  readonly requests: string[] = [];

  add(
    title: string,
    files: Record<string, string | Buffer>,
    more: Partial<
      Pick<Manuscript, "pages" | "updated" | "deleted" | "missing" | "members">
    > = {},
  ): Manuscript {
    const item: Manuscript = {
      id: randomUUID(),
      title,
      main: null,
      engine: null,
      agents: false,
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
      members: [{ account_id: "a", display_name: "甲", role: "owner" }],
      versions: [],
      changes: {},
      kept: new Map(),
      notes: this.notesOn(() => item),
      ...more,
    };
    for (const [path, content] of Object.entries(files))
      this.put(item, path, content);
    this.pass(item);
    this.manuscripts.set(item.id, item);
    return item;
  }
  private notesOn(item: () => Manuscript) {
    const file = (id: string) => this.files(item()).get(id);
    return new NotesInMemory({
      doc: () => item().doc,
      text: (id) => (file(id)?.get(WRITING_DOC.text) as Y.Text) ?? null,
      deleted: (id) => !!file(id)?.has(WRITING_DOC.deleted),
      person: (account) =>
        this.people.find((one) => one.account_id === account)!,
      role: (account) =>
        item().members.find((one) => one.account_id === account)!.role,
      tell: (note_id, note) => {
        for (const line of item().lines)
          line.socket.send(
            message(WRITING_SYNC.note, (encoder) =>
              encoding.writeVarString(
                encoder,
                JSON.stringify({ note_id, note }),
              ),
            ),
          );
      },
      refuse: (code, status) => new Refused(code, status),
    });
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
      ([, file]) =>
        file.get(WRITING_DOC.path) === path && !file.has(WRITING_DOC.deleted),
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

  /** Changes what somebody may do, null for no longer a member; his pages are told at once. */
  async give(
    item: Manuscript,
    account: string,
    role: WritingMember["role"] | null,
  ) {
    const member = item.members.find((one) => one.account_id === account);
    item.members =
      role === null
        ? item.members.filter((one) => one !== member)
        : member
          ? item.members.map((one) => (one === member ? { ...one, role } : one))
          : [
              ...item.members,
              {
                ...this.people.find((one) => one.account_id === account)!,
                role,
              },
            ];
    for (const line of [...item.lines])
      if (line.account === account) {
        this.left(line, item);
        await line.socket.close({
          code: role === null ? WRITING_CLOSE.gone : WRITING_CLOSE.role,
        });
      }
  }
  /** Deletes a file as this account. */
  remove(item: Manuscript, path: string, account: string) {
    const file = this.files(item).get(this.fileId(item, path))!;
    item.doc.transact(() => {
      file.set(WRITING_DOC.deleted, new Date().toISOString());
      file.set(WRITING_DOC.deletedBy, account);
    });
  }
  private present(item: Manuscript) {
    const here = [...item.lines].flatMap(({ client, account }) =>
      client === null
        ? []
        : [
            {
              account_id: account,
              display_name: this.people.find(
                (one) => one.account_id === account,
              )!.display_name,
              client_id: client,
            },
          ],
    );
    for (const line of item.lines)
      line.socket.send(
        message(WRITING_SYNC.present, (encoder) =>
          encoding.writeVarString(encoder, JSON.stringify(here)),
        ),
      );
  }
  private left(line: Line, item: Manuscript) {
    if (item.lines.delete(line)) this.present(item);
  }
  /** A page's cursor: it speaks for its own client only. */
  private pointed(
    line: Line,
    item: Manuscript,
    data: Buffer,
    body: Uint8Array,
  ) {
    const update = decoding.createDecoder(body);
    if (decoding.readVarUint(update) !== 1) throw new Error("one client each");
    const client = decoding.readVarUint(update),
      first = line.client === null;
    if (!first && client !== line.client) throw new Error("not its client");
    line.client = client;
    line.cursor = data;
    if (first) {
      for (const other of item.lines)
        if (other !== line && other.cursor) line.socket.send(other.cursor);
      this.present(item);
    }
    for (const other of item.lines) if (other !== line) other.socket.send(data);
  }

  private connect(socket: WebSocketRoute, page: string) {
    this.opened.push(Date.now());
    const account = this.signedInAs.get(page) ?? page;
    const id = /manuscripts\/([^/]+)\/sync/u.exec(socket.url())![1]!,
      item = this.manuscripts.get(id);
    if (this.down || this.signedOut) return void socket.close({ code: 1011 });
    if (new URL(socket.url()).searchParams.get("account") !== account)
      return void socket.close({ code: WRITING_CLOSE.account });
    const member = item?.members.find((one) => one.account_id === account);
    if (!item || item.deleted || !member)
      return void socket.close({ code: WRITING_CLOSE.gone });
    const line: Line = {
      socket,
      account,
      client: null,
      cursor: null,
      received: 0,
      stored: 0,
    };
    item.lines.add(line);
    socket.onClose(() => this.left(line, item));
    socket.onMessage((data) => {
      if (this.down || this.silent || !item.lines.has(line)) return;
      if (this.breaks) return void socket.close({ code: 1011 });
      const decoder = decoding.createDecoder(new Uint8Array(Buffer.from(data)));
      const kind = decoding.readVarUint(decoder);
      if (kind === WRITING_SYNC.awareness)
        return this.pointed(
          line,
          item,
          Buffer.from(data),
          decoding.readVarUint8Array(decoder),
        );
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, WRITING_SYNC.sync);
      if (!["owner", "editor"].includes(member.role)) {
        // Read into a copy: a reader's change is refused before it counts.
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(item.doc));
        let changed = false;
        copy.on("update", () => (changed = true));
        const body = decoding.clone(decoder);
        readSyncMessage(body, encoding.createEncoder(), copy, null);
        if (changed) return void socket.close({ code: WRITING_CLOSE.invalid });
      }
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

  private summary(item: Manuscript, account: string): WritingManuscriptSummary {
    const texts = this.current(item).flatMap(([, file]) =>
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
      role: item.members.find((one) => one.account_id === account)!.role,
      members: item.members,
      created_at: item.updated,
      updated_at: item.updated,
      updated_by: item.members.at(-1)!.display_name,
      pages: item.pages,
      cited: cited.size,
      missing_citations: item.missing,
      agents: item.agents,
      deleted_at: item.deleted,
    };
  }
  /** The files that are not deleted. */
  current(item: Manuscript) {
    return [...this.files(item)].filter(
      ([, file]) => !file.has(WRITING_DOC.deleted),
    );
  }
  private whole(item: Manuscript, account: string): WritingManuscript {
    const files = this.current(item).map(([file_id, file]) => ({
      file_id,
      path: String(file.get(WRITING_DOC.path)),
      kind: file.get(WRITING_DOC.kind) as "text" | "asset",
      sha256: (file.get(WRITING_DOC.sha256) as string) ?? null,
      bytes: (file.get(WRITING_DOC.bytes) as number) ?? 0,
    }));
    return {
      ...this.summary(item, account),
      deleted_files: [...this.files(item)].flatMap(([file_id, file]) =>
        file.has(WRITING_DOC.deleted)
          ? [
              {
                file_id,
                path: String(file.get(WRITING_DOC.path)),
                deleted_at: String(file.get(WRITING_DOC.deleted)),
                deleted_by:
                  this.people.find(
                    (one) => one.account_id === file.get(WRITING_DOC.deletedBy),
                  )?.display_name ?? null,
              },
            ]
          : [],
      ),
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

  private restore(item: Manuscript, version: number, request: unknown) {
    const wanted = parseWritingRestore(request);
    this.restores.push({ version, ...wanted });
    const code = this.refuseRestore;
    this.refuseRestore = null;
    if (code) throw new Refused(code, 409);
    const at = new Date().toISOString(),
      next = item.versions[0]!.version + 1;
    item.versions = [
      {
        version: next,
        from: at,
        at,
        name: null,
        reason: "restored",
        restored: {
          version,
          file_id: wanted.file_id ?? null,
          change: !!wanted.change,
        },
        by: [this.people[0]!],
        files: [],
      },
      ...item.versions,
    ];
    item.changes[`${next - 1}-${next}`] = [];
  }
  private history(item: Manuscript, rest: string, url: URL, request: Request) {
    if (rest === "") return { versions: item.versions };
    if (rest === "/changes") {
      const from = Number(url.searchParams.get("from")),
        to = Number(url.searchParams.get("to"));
      return {
        from,
        to,
        people: this.people,
        files: item.changes[`${from}-${to}`],
      };
    }
    const [, number, action = ""] = /^\/(\d+)(.*)$/u.exec(rest)!,
      version = Number(number);
    if (action === "/restore") {
      this.restore(item, version, request.postDataJSON());
      return this.whole(item, "a");
    }
    const { name } = parseWritingVersionName(request.postDataJSON());
    item.versions = item.versions.map((one) =>
      one.version === version ? { ...one, name } : one,
    );
    return item.versions.find((one) => one.version === version);
  }

  private async answer(route: Route, page: string): Promise<void> {
    const account = this.signedInAs.get(page) ?? page;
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
    if (path === "/people") return json({ people: this.people });
    if (path === "/manuscripts" && method === "GET") {
      const deleted = url.searchParams.get("deleted") === "1";
      return json({
        manuscripts: [...this.manuscripts.values()]
          .filter(
            (item) =>
              !!item.deleted === deleted &&
              item.members.some((one) => one.account_id === account),
          )
          .sort((a, b) => b.updated.localeCompare(a.updated))
          .map((item) => this.summary(item, account)),
      });
    }
    if (path === "/manuscripts") {
      const { title } = parseWritingCreate(request.postDataJSON());
      const text =
        "\\documentclass{article}\n\n\\begin{document}\n\n\\end{document}\n";
      return json(
        this.whole(this.add(title, { "main.tex": text }), account),
        201,
      );
    }
    if (path === "/manuscripts/import") {
      const item = await this.sample(url.searchParams.get("title")!);
      return json(
        {
          manuscript: this.whole(item, account),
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
    if (
      !item ||
      (item.deleted && rest !== "/restore") ||
      !item.members.some((one) => one.account_id === account)
    )
      throw new Refused("writing-not-found", 404);
    if (rest.startsWith("/members/")) {
      const who = rest.slice("/members/".length);
      if (method === "DELETE") await this.give(item, who, null);
      else {
        const { role } = parseWritingMember(request.postDataJSON());
        if (role === "owner") await this.give(item, account, "editor");
        await this.give(item, who, role);
      }
      return json(who === account ? {} : this.whole(item, account));
    }
    const note = /^\/notes\/?(.*)$/u.exec(rest);
    if (note)
      return json(
        item.notes.answer(
          method,
          note[1]!,
          method === "POST" ? request.postDataJSON() : null,
          account,
        ),
      );
    const old = /^\/history\/(\d+\/)files\/(.+)$/u.exec(rest);
    if (old)
      return bytes(
        item.kept.get(old[1]! + old[2]!)!,
        "application/octet-stream",
      );
    if (rest.startsWith("/history"))
      return json(
        this.history(item, rest.slice("/history".length), url, request),
      );
    if (rest === "") {
      if (method === "POST") {
        const change = parseWritingUpdate(request.postDataJSON());
        if (this.refuseUpdate) throw new Refused(this.refuseUpdate, 403);
        if (change.title) item.title = change.title;
        if (change.main_file) item.main = change.main_file;
        if (change.engine !== undefined) item.engine = change.engine;
        if (change.agents !== undefined) item.agents = change.agents;
      }
      return json(this.whole(item, account));
    }
    if (rest === "/delete" || rest === "/restore") {
      item.deleted = rest === "/delete" ? new Date().toISOString() : null;
      return json(this.summary(item, account));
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
      return json(
        this.whole(item, account).files.find((one) => one.file_id === file),
      );
    }
    if (rest === "/files") {
      this.change(
        item,
        parseWritingFileOperation(request.postDataJSON()),
        account,
      );
      return json(this.whole(item, account));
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
    account: string,
  ) {
    const taken = (path: string) =>
      this.current(item).some(
        ([, file]) => file.get(WRITING_DOC.path) === path,
      );
    const pathOf = (id: string) =>
      String(this.files(item).get(id)!.get(WRITING_DOC.path));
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
        this.remove(item, pathOf(operation.file_id), account);
        return;
      case "restore": {
        const file = this.files(item).get(operation.file_id)!,
          path = operation.path ?? pathOf(operation.file_id);
        if (taken(path)) throw new Refused("writing-path-taken", 409);
        item.doc.transact(() => {
          file.set(WRITING_DOC.path, path);
          file.delete(WRITING_DOC.deleted);
          file.delete(WRITING_DOC.deletedBy);
        });
        return;
      }
      case "rename-folder":
      case "delete-folder": {
        const from =
          operation.operation === "delete-folder"
            ? operation.path
            : operation.from;
        for (const [, file] of this.current(item)) {
          const path = String(file.get(WRITING_DOC.path));
          if (!path.startsWith(`${from}/`)) continue;
          if (operation.operation === "delete-folder")
            this.remove(item, path, account);
          else
            file.set(WRITING_DOC.path, operation.to + path.slice(from.length));
        }
      }
    }
  }

  /** The page talks to this service as this account, and is told that it is there. */
  async serve(page: Page | BrowserContext, account = "a"): Promise<void> {
    await page.route("**/auth/status", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...((await response.json()) as object),
          actor: `account:${this.signedInAs.get(account) ?? account}/web-session:1`,
          accounts: true,
          writing: true,
        },
      });
    });
    await page.route(/\/api\/writing\//u, (route) =>
      this.answer(route, account).catch((error: unknown) =>
        error instanceof Refused
          ? route.fulfill({ status: error.status, json: { code: error.code } })
          : Promise.reject(error),
      ),
    );
    await page.routeWebSocket(/\/api\/writing\/.*\/sync/u, (socket) =>
      this.connect(socket, account),
    );
  }
}
