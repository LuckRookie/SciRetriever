import { randomUUID } from "node:crypto";
import {
  WRITING_CLOSE,
  WRITING_LIMITS,
  writingPath,
  type WritingCiteResult,
  type WritingCreateRequest,
  type WritingFile,
  type WritingFileOperation,
  type WritingImportResult,
  type WritingManuscript,
  type WritingManuscriptSummary,
  type WritingOwnedManuscripts,
  type WritingPerson,
  type WritingRole,
  type WritingUpdateRequest,
} from "@sciretriever/contracts";
import * as Y from "yjs";
import { isTextPath, readArchive } from "./archive.js";
import type { AssetFiles, ReceivedFile } from "./assets.js";
import { planCitation } from "./citations.js";
import type { Compiling } from "./compiling.js";
import {
  appendText,
  decodeText,
  deleteFile,
  fileBytes,
  movePath,
  putFile,
  reviveFile,
  tooMuch,
  type FileContent,
  type ManuscriptFile,
} from "./document.js";
import { WritingError } from "./errors.js";
import type { History } from "./history.js";
import { bibliographyPath, isBib, isTex, mainFile } from "./latex.js";
import { pathTaken } from "./paths.js";
import type { Rooms } from "./rooms.js";
import type { WritingStore } from "./store.js";

type Row = NonNullable<ReturnType<WritingStore["row"]>>;

const mayWrite = (role: WritingRole): boolean =>
  role === "owner" || role === "editor";

/** Notes leave the text alone: who reviews writes them too. */
const mayNote = (role: WritingRole): boolean =>
  mayWrite(role) || role === "reviewer";

const listed = (file: ManuscriptFile): WritingFile => ({
  file_id: file.file_id,
  path: file.path,
  kind: file.kind,
  sha256: file.kind === "asset" ? file.sha256 : null,
  bytes: fileBytes(file),
});

function validPath(value: string): string {
  const path = writingPath(value);
  if (path === null) throw new WritingError("writing-path-invalid");
  return path;
}

/**
 * What a new manuscript starts with: an empty page. `ctex` lets Chinese be
 * written at once; its plain scheme leaves an English paper as it would be.
 */
export const NEW_MANUSCRIPT = `\\documentclass{article}
\\usepackage[scheme=plain]{ctex}

\\begin{document}

\\end{document}
`;

/** What can be done with manuscripts, each time for one account. */
export class Manuscripts {
  constructor(
    private readonly store: WritingStore,
    private readonly rooms: Rooms,
    private readonly assets: AssetFiles,
    private readonly compiling: Compiling,
    private readonly history: History,
  ) {}

  /** Another's manuscript, a deleted one and none at all look the same. */
  role(accountId: string, id: string): WritingRole {
    const role = this.store.role(id, accountId);
    if (!role || this.store.row(id)?.deleted_at)
      throw new WritingError("writing-not-found");
    return role;
  }

  canWrite(accountId: string, id: string): boolean {
    return mayWrite(this.role(accountId, id));
  }

  toWrite(accountId: string, id: string): void {
    if (!this.canWrite(accountId, id))
      throw new WritingError("writing-forbidden");
  }

  toNote(accountId: string, id: string): void {
    if (!mayNote(this.role(accountId, id)))
      throw new WritingError("writing-forbidden");
  }

  /** A deleted manuscript is still its owner's. */
  private own(accountId: string, id: string): void {
    const role = this.store.role(id, accountId);
    if (!role) throw new WritingError("writing-not-found");
    if (role !== "owner") throw new WritingError("writing-forbidden");
  }

  async list(
    accountId: string,
    deleted: boolean,
  ): Promise<readonly WritingManuscriptSummary[]> {
    // Counts a killed process did not get to.
    for (const row of this.store.list(accountId, deleted))
      if (row.settled_seq < row.seq) await this.rooms.settle(row.manuscript_id);
    return this.store
      .list(accountId, deleted)
      .map((row) => this.summary(accountId, row));
  }

  private summary(accountId: string, row: Row): WritingManuscriptSummary {
    return {
      manuscript_id: row.manuscript_id,
      title: row.title,
      role: this.store.role(row.manuscript_id, accountId)!,
      members: this.store.members(row.manuscript_id),
      created_at: row.created_at,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
      pages: row.pages,
      cited: row.cited,
      missing_citations: row.missing_citations,
      deleted_at: row.deleted_at,
    };
  }

  read(accountId: string, id: string): WritingManuscript {
    this.role(accountId, id);
    const row = this.store.row(id)!;
    const files = this.rooms.files(id);
    return {
      ...this.summary(accountId, row),
      main_file: mainFile(files, row.main_file)?.file_id ?? null,
      engine: row.engine,
      files: files.map(listed),
      deleted_files: this.rooms
        .allFiles(id)
        .flatMap(({ file_id, path, deleted }) =>
          deleted
            ? {
                file_id,
                path,
                deleted_at: deleted.at,
                deleted_by: this.store.nameOf(deleted.by),
              }
            : [],
        )
        .sort((a, b) => (a.deleted_at < b.deleted_at ? 1 : -1)),
    };
  }

  /** Adds someone, changes what they may do, or hands the manuscript over to them. */
  setMember(
    accountId: string,
    id: string,
    person: WritingPerson,
    role: WritingRole,
  ): WritingManuscript {
    this.role(accountId, id);
    this.own(accountId, id);
    if (person.account_id === accountId && role !== "owner")
      throw new WritingError("writing-owner-needed");
    this.give(accountId, id, person, role);
    return this.read(accountId, id);
  }

  /** Whose pages are open read again what they may do. */
  private give(
    owner: string,
    id: string,
    { account_id: other, display_name }: WritingPerson,
    role: WritingRole,
  ): void {
    if (this.store.role(id, other) === role) return;
    this.store.remember(other, display_name);
    this.store.setMember(id, other, role);
    this.rooms.dismiss(id, WRITING_CLOSE.role, other);
    if (role === "owner") this.rooms.dismiss(id, WRITING_CLOSE.role, owner);
  }

  /**
   * What an account owns and has not deleted, for the administrator who hands
   * it over: that the account is disabled is the portal's to know.
   */
  owned(owner: string): WritingOwnedManuscripts {
    return {
      manuscripts: this.store
        .list(owner, false)
        .filter((row) => this.store.role(row.manuscript_id, owner) === "owner")
        .map(({ manuscript_id, title, updated_at }) => ({
          manuscript_id,
          title,
          updated_at,
          members: this.store.members(manuscript_id),
        })),
    };
  }

  handOver(owner: string, id: string, to: WritingPerson): void {
    if (this.role(owner, id) !== "owner")
      throw new WritingError("writing-not-found");
    this.give(owner, id, to, "owner");
  }

  /** Null to someone who left by themselves. */
  removeMember(
    accountId: string,
    id: string,
    other: string,
  ): WritingManuscript | null {
    const role = this.role(accountId, id);
    if (other !== accountId) this.own(accountId, id);
    else if (role === "owner") throw new WritingError("writing-owner-needed");
    if (!this.store.role(id, other))
      throw new WritingError("writing-person-not-found");
    this.store.removeMember(id, other);
    this.rooms.dismiss(id, WRITING_CLOSE.gone, other);
    return other === accountId ? null : this.read(accountId, id);
  }

  create(accountId: string, request: WritingCreateRequest): WritingManuscript {
    return this.add(
      accountId,
      titleOf(request.title),
      [{ path: "main.tex", content: { kind: "text", text: NEW_MANUSCRIPT } }],
      [],
      "created",
    );
  }

  async import(
    accountId: string,
    rawTitle: string,
    archive: string,
  ): Promise<WritingImportResult> {
    const title = titleOf(rawTitle);
    const { files, received, skipped } = await readArchive(
      archive,
      this.assets,
    );
    return {
      manuscript: this.add(accountId, title, files, received, "imported"),
      skipped,
    };
  }

  private add(
    accountId: string,
    title: string,
    files: readonly { readonly path: string; readonly content: FileContent }[],
    received: readonly ReceivedFile[],
    reason: "created" | "imported",
  ): WritingManuscript {
    const id = randomUUID();
    const doc = new Y.Doc();
    doc.transact(() => {
      for (const file of files)
        putFile(doc, randomUUID(), file.path, file.content);
    });
    this.assets.keep(received);
    this.store.create({
      manuscript_id: id,
      title,
      account_id: accountId,
      document: Y.encodeStateAsUpdate(doc),
      assets: received,
    });
    doc.destroy();
    void this.rooms.settle(id);
    void this.history.keep(id, { reason, restored: null });
    return this.read(accountId, id);
  }

  update(
    accountId: string,
    id: string,
    request: WritingUpdateRequest,
  ): WritingManuscript {
    this.toWrite(accountId, id);
    if (request.title !== undefined) this.own(accountId, id);
    if (request.main_file !== undefined) {
      const file = this.file(id, request.main_file);
      if (!isTex(file)) throw new WritingError("writing-main-file-needed");
    }
    this.store.setDetails(id, accountId, {
      ...request,
      ...(request.title === undefined ? {} : { title: titleOf(request.title) }),
    });
    this.compiling.soon(id);
    return this.read(accountId, id);
  }

  delete(accountId: string, id: string): WritingManuscriptSummary {
    this.own(accountId, id);
    this.rooms.dismiss(id, WRITING_CLOSE.gone);
    this.store.setDeleted(id, true);
    this.compiling.discard(id);
    return this.summary(accountId, this.store.row(id)!);
  }

  restore(accountId: string, id: string): WritingManuscriptSummary {
    this.own(accountId, id);
    this.store.setDeleted(id, false);
    return this.summary(accountId, this.store.row(id)!);
  }

  private file(id: string, fileId: string): ManuscriptFile {
    const file = this.rooms.files(id).find((item) => item.file_id === fileId);
    if (!file) throw new WritingError("writing-not-found");
    return file;
  }

  readFile(accountId: string, id: string, fileId: string): ManuscriptFile {
    this.role(accountId, id);
    return this.file(id, fileId);
  }

  changeFiles(
    accountId: string,
    id: string,
    operation: WritingFileOperation,
  ): WritingManuscript {
    this.toWrite(accountId, id);
    const files = this.rooms.files(id);
    const below = (folder: string) => {
      const found = files.filter((file) => file.path.startsWith(`${folder}/`));
      if (!found.length) throw new WritingError("writing-not-found");
      return found;
    };
    switch (operation.operation) {
      case "create": {
        const path = validPath(operation.path);
        if (!isTextPath(path)) throw new WritingError("writing-path-invalid");
        this.put(accountId, id, path, { kind: "text", text: "" }, false);
        break;
      }
      case "rename":
        this.move(accountId, id, files, [
          [this.file(id, operation.file_id), validPath(operation.path)],
        ]);
        break;
      case "rename-folder": {
        const from = validPath(operation.from);
        const to = validPath(operation.to);
        this.move(
          accountId,
          id,
          files,
          below(from).map((file) => [
            file,
            validPath(to + file.path.slice(from.length)),
          ]),
        );
        break;
      }
      case "delete":
      case "delete-folder": {
        const gone =
          operation.operation === "delete"
            ? [this.file(id, operation.file_id)]
            : below(validPath(operation.path));
        this.rooms.change(id, accountId, (doc) => {
          for (const file of gone) deleteFile(doc, file.file_id, accountId);
        });
        break;
      }
      case "restore": {
        const file = this.rooms
          .allFiles(id)
          .find((item) => item.deleted && item.file_id === operation.file_id);
        if (!file) throw new WritingError("writing-not-found");
        const path = validPath(operation.path ?? file.path);
        if (pathTaken(new Set(files.map((item) => item.path)), path))
          throw new WritingError("writing-path-taken");
        if (tooMuch([...files, file]))
          throw new WritingError("writing-too-large");
        this.rooms.change(id, accountId, (doc) => {
          reviveFile(doc, file.file_id);
          if (path !== file.path) movePath(doc, file.file_id, path);
        });
        break;
      }
    }
    return this.read(accountId, id);
  }

  private move(
    accountId: string,
    id: string,
    files: readonly ManuscriptFile[],
    moves: readonly (readonly [ManuscriptFile, string])[],
  ): void {
    const moving = new Set(moves.map(([file]) => file));
    const paths = new Set(
      files.filter((file) => !moving.has(file)).map((file) => file.path),
    );
    for (const [, path] of moves) {
      if (pathTaken(paths, path)) throw new WritingError("writing-path-taken");
      paths.add(path);
    }
    this.rooms.change(id, accountId, (doc) => {
      for (const [file, path] of moves) movePath(doc, file.file_id, path);
    });
  }

  /** Bytes sent for a path: a new file, or the new content of the one there. */
  async upload(
    accountId: string,
    id: string,
    rawPath: string,
    body: AsyncIterable<Uint8Array>,
  ): Promise<WritingFile> {
    this.toWrite(accountId, id);
    const path = validPath(rawPath);
    const limit = isTextPath(path)
      ? WRITING_LIMITS.text_bytes
      : WRITING_LIMITS.asset_bytes;
    let bytes: Uint8Array[] | undefined;
    if (isTextPath(path)) {
      bytes = [];
      body = keeping(body, bytes);
    }
    const received = await this.assets.receive(body, limit);
    try {
      const text = bytes ? decodeText(Buffer.concat(bytes)) : null;
      // It may have been deleted, or closed to this account, while it came.
      this.toWrite(accountId, id);
      return this.put(
        accountId,
        id,
        path,
        text === null
          ? { kind: "asset", sha256: received.sha256, bytes: received.bytes }
          : { kind: "text", text },
        true,
        received,
      );
    } finally {
      await this.assets.discard(received);
    }
  }

  private put(
    accountId: string,
    id: string,
    path: string,
    content: FileContent,
    replace: boolean,
    received?: ReceivedFile,
  ): WritingFile {
    const files = this.rooms.files(id);
    const present = replace && files.find((file) => file.path === path);
    const others = files.filter((file) => file !== present);
    if (pathTaken(new Set(others.map((file) => file.path)), path))
      throw new WritingError("writing-path-taken");
    if (tooMuch([...others, content]))
      throw new WritingError("writing-too-large");
    const kept = content.kind === "asset" && received ? [received] : [];
    this.assets.keep(kept);
    const fileId = present ? present.file_id : randomUUID();
    this.rooms.change(
      id,
      accountId,
      (doc) => putFile(doc, fileId, path, content),
      kept,
    );
    return listed(this.file(id, fileId));
  }

  cite(accountId: string, id: string, bibtex: string): WritingCiteResult {
    this.toWrite(accountId, id);
    const files = this.rooms.files(id);
    const plan = planCitation(bibtex, files.filter(isBib));
    if (!plan) throw new WritingError("writing-citation-invalid");
    if ("path" in plan)
      return { key: plan.key, added: false, bib_file: plan.path };
    const main = mainFile(files, this.store.row(id)!.main_file);
    const path = validPath(bibliographyPath(files, main));
    const target = files.find((file) => file.path === path);
    if (!target)
      this.put(accountId, id, path, { kind: "text", text: plan.text }, false);
    else if (target.kind === "asset")
      throw new WritingError("writing-path-taken");
    else {
      const before = target.text.trim()
        ? target.text.endsWith("\n")
          ? "\n"
          : "\n\n"
        : "";
      if (
        fileBytes(target) + Buffer.byteLength(plan.text) + 2 >
        WRITING_LIMITS.text_bytes
      )
        throw new WritingError("writing-too-large");
      this.rooms.change(id, accountId, (doc) =>
        appendText(doc, target.file_id, before + plan.text),
      );
    }
    return { key: plan.key, added: true, bib_file: path };
  }

  /** What `export` puts in the archive, and what to call it. */
  exported(
    accountId: string,
    id: string,
  ): {
    readonly title: string;
    readonly files: readonly ManuscriptFile[];
    /** The bibliography LaTeX made, which journals ask for. */
    readonly bbl: { readonly path: string; readonly source: string } | null;
  } {
    this.role(accountId, id);
    const row = this.store.row(id)!;
    const files = this.rooms.files(id);
    const source = this.compiling.bbl(id);
    const path = mainFile(files, row.main_file)?.path.replace(
      /\.tex$/iu,
      ".bbl",
    );
    return {
      title: row.title,
      files,
      bbl:
        source &&
        path &&
        !pathTaken(new Set(files.map((file) => file.path)), path)
          ? { path, source }
          : null,
    };
  }
}

function titleOf(value: string): string {
  const title = value.replace(/\s+/gu, " ").trim();
  if (!title || title.length > 500)
    throw new WritingError("writing-input-invalid");
  return title;
}

async function* keeping(
  chunks: AsyncIterable<Uint8Array>,
  into: Uint8Array[],
): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks) {
    into.push(chunk);
    yield chunk;
  }
}
