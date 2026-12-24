import { setImmediate as pause } from "node:timers/promises";
import {
  WRITING_LIMITS,
  type WritingHistory,
  type WritingPerson,
  type WritingRestoreRequest,
  type WritingVersion,
  type WritingVersionChanges,
} from "@sciretriever/contracts";
import * as Y from "yjs";
import { createLogger } from "../logging/index.js";
import { placeAfter, placeAt, settled } from "./changes.js";
import {
  deleteFile,
  fileBytes,
  movePath,
  putFile,
  replaceAt,
  reviveFile,
  takeBack,
  tooMuch,
  type AnyFile,
  type FileContent,
  type ManuscriptFile,
} from "./document.js";
import { WritingError } from "./errors.js";
import type { VersionReason } from "./history-store.js";
import { pathTaken } from "./paths.js";
import type { Rooms } from "./rooms.js";
import type { WritingStore } from "./store.js";
import {
  compareFile,
  replay,
  runOver,
  type FileThen,
  type FileVersion,
  type NewFileVersion,
} from "./versions.js";

const log = createLogger("writing.history");

const EVERY_MS = 5 * 60_000;
/** What others write waits no longer than this for a version being made. */
const SLICE_MS = 15;
const WRITTEN: VersionReason = { reason: "written", restored: null };

/** The versions of manuscripts: when one is kept, what they say, going back (technical 11 §3.4). */
export class History {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last version asked for, by manuscript; each waits for the one before it. */
  private readonly keeping = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    private readonly store: WritingStore,
    private readonly rooms: Rooms,
    private readonly everyMs = EVERY_MS,
  ) {}

  /** Something is written: a version of it is kept within five minutes. */
  soon(id: string): void {
    if (this.closed || this.timers.has(id)) return;
    const timer = setTimeout(() => void this.keep(id), this.everyMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  /**
   * Makes a version of all written by now, or up to `seq`; nothing when
   * nothing is new. It never fails: what could not be kept stays as it was
   * stored, for a later one.
   */
  keep(id: string, why = WRITTEN, seq?: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const work = this.make(id, why, this.keeping.get(id), seq)
      .catch((error: unknown) => {
        log.error("version-not-kept", {
          manuscript_id: id,
          code: (error as { code?: string }).code ?? "unknown",
        });
        this.soon(id);
      })
      .finally(() => {
        if (this.keeping.get(id) === work) this.keeping.delete(id);
      });
    this.keeping.set(id, work);
    return work;
  }

  private async make(
    id: string,
    why: VersionReason,
    before: Promise<void> | undefined,
    seq = this.rooms.seq(id),
  ): Promise<void> {
    await before;
    const { history } = this.store;
    const { base, updates } = history.unkept(id, seq);
    const known = history.latest(id) > 0;
    if (!updates.length && (known || !base)) return;
    const doc = documentOf(base);
    const work = replay(doc, known, updates);
    let since = performance.now();
    let step = work.next();
    while (!step.done) {
      if (performance.now() - since > SLICE_MS) {
        await pause();
        since = performance.now();
      }
      step = work.next();
    }
    const row = this.store.row(id)!;
    await history.keep(
      id,
      seq,
      Y.encodeStateAsUpdate(doc),
      {
        ...why,
        from: (known && updates[0]?.at) || row.created_at,
        at: updates.at(-1)?.at ?? row.updated_at,
      },
      step.value,
    );
    doc.destroy();
    this.rooms.kept(id, seq);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    await Promise.all(this.keeping.values());
  }

  /** Every version, once what is new has become one. */
  async list(id: string): Promise<WritingHistory> {
    await this.keep(id);
    return { versions: this.versions(id) };
  }

  private versions(id: string, version?: number): readonly WritingVersion[] {
    return this.store.history
      .versions(id, version)
      .map((item) => ({ ...item, by: this.people(item.by) }));
  }

  private people(accounts: readonly string[]): readonly WritingPerson[] {
    return accounts.map((account_id) => ({
      account_id,
      display_name: this.store.nameOf(account_id),
    }));
  }

  private version(id: string, version: number): WritingVersion {
    const [found] = this.versions(id, version);
    if (!found) throw new WritingError("writing-version-not-found");
    return found;
  }

  name(id: string, version: number, name: string | null): WritingVersion {
    this.version(id, version);
    this.store.history.name(id, version, name?.trim() || null);
    return this.version(id, version);
  }

  changes(id: string, from: number, to: number): WritingVersionChanges {
    if (from > to) throw new WritingError("writing-input-invalid");
    if (from) this.version(id, from);
    this.version(id, to);
    const was = this.store.history.filesAt(id, from);
    const by = new Set<string>();
    for (const version of this.store.history.versions(id))
      if (version.version > from && version.version <= to)
        for (const account of version.by) by.add(account);
    return {
      from,
      to,
      people: this.people([...by]),
      files: [...byFile(this.store.history.filesBetween(id, from, to))]
        .flatMap(([fileId, later]) => {
          const then = was.get(fileId);
          return compareFile(then, this.textThen(id, then), later) ?? [];
        })
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
  }

  private textThen(id: string, then: FileThen | undefined): string {
    return then?.kind === "text"
      ? this.store.history.text(id, then.sha256)
      : "";
  }

  private contentThen(id: string, then: FileThen): FileContent {
    return then.kind === "text"
      ? { kind: "text", text: this.textThen(id, then) }
      : { kind: "asset", sha256: then.sha256, bytes: then.bytes };
  }

  /** One file as it was in a version. */
  file(id: string, version: number, fileId: string): ManuscriptFile {
    this.version(id, version);
    const then = this.store.history.filesAt(id, version).get(fileId);
    if (!then || then.deleted) throw new WritingError("writing-not-found");
    return { file_id: fileId, path: then.path, ...this.contentThen(id, then) };
  }

  /**
   * Puts the manuscript, one file or one place back to how it was. `allowed`
   * is asked again when it comes to it.
   */
  async restore(
    accountId: string,
    id: string,
    version: number,
    request: WritingRestoreRequest,
    allowed: () => void,
  ): Promise<void> {
    this.version(id, version);
    // Leaves little to read between here and the change, where nobody can write.
    await this.keep(id);
    allowed();
    const before = this.rooms.seq(id);
    const later = byFile([
      ...this.store.history.filesBetween(
        id,
        version,
        this.store.history.latest(id),
      ),
      ...this.unkept(id, before).map(({ file }) => file),
    ]);
    const write = request.change
      ? this.placeBack(id, version, request.file_id, request.change, later)
      : this.filesBack(accountId, id, version, request.file_id, later);
    this.rooms.change(id, accountId, write);
    const after = this.rooms.seq(id);
    if (after === before) return;
    await Promise.all([
      this.keep(id, WRITTEN, before),
      this.keep(
        id,
        {
          reason: "restored",
          restored: {
            version,
            file_id: request.file_id ?? null,
            change: request.change !== undefined,
          },
        },
        after,
      ),
    ]);
  }

  /** What no version has yet, read at once. */
  private unkept(id: string, seq: number): readonly NewFileVersion[] {
    const { base, updates } = this.store.history.unkept(id, seq);
    if (!updates.length) return [];
    const doc = documentOf(base);
    const work = replay(doc, true, updates);
    let step = work.next();
    while (!step.done) step = work.next();
    doc.destroy();
    return step.value;
  }

  private filesBack(
    accountId: string,
    id: string,
    version: number,
    only: string | undefined,
    later: ReadonlyMap<string, readonly FileVersion[]>,
  ): (doc: Y.Doc) => void {
    const files = this.rooms.allFiles(id);
    const wanted = new Map(
      [...this.store.history.filesAt(id, version)].filter(
        ([fileId, then]) => !then.deleted && (!only || fileId === only),
      ),
    );
    if (only && !wanted.has(only)) throw new WritingError("writing-not-found");
    const others = files.filter(
      (file) => only && !file.deleted && file.file_id !== only,
    );
    const paths = new Set(others.map((file) => file.path));
    const back = [...wanted].map(([fileId, then]) => {
      if (pathTaken(paths, then.path))
        throw new WritingError("writing-path-taken");
      return { fileId, then, content: this.contentThen(id, then) };
    });
    if (tooMuch([...others, ...back.map(({ content }) => content)]))
      throw new WritingError("writing-too-large");
    return (doc) => {
      for (const { fileId, then, content } of back) {
        const now = files.find((file) => file.file_id === fileId)!;
        if (now.deleted) reviveFile(doc, fileId);
        if (now.path !== then.path) movePath(doc, fileId, then.path);
        if (content.kind === "text" && now.kind === "text")
          takeBack(
            doc,
            fileId,
            settled(runOver(content.text, later.get(fileId) ?? [])),
          );
        else if (!sameAsset(now, content))
          putFile(doc, fileId, then.path, content);
      }
      if (!only)
        for (const file of files)
          if (!file.deleted && !wanted.has(file.file_id))
            deleteFile(doc, file.file_id, accountId);
    };
  }

  private placeBack(
    id: string,
    version: number,
    fileId: string | undefined,
    { from, index }: NonNullable<WritingRestoreRequest["change"]>,
    later: ReadonlyMap<string, readonly FileVersion[]>,
  ): (doc: Y.Doc) => void {
    const change = this.changes(id, from, version).files.find(
      (file) => file.file_id === fileId,
    );
    const place = change?.changes && placeAt(change.changes, index);
    if (!fileId || !place) throw new WritingError("writing-input-invalid");
    const now = this.rooms.files(id).find((file) => file.file_id === fileId);
    const text = this.textThen(
      id,
      this.store.history.filesAt(id, version).get(fileId),
    );
    const at =
      change.state === "deleted" || now?.kind !== "text"
        ? null
        : placeAfter(
            settled(runOver(text, later.get(fileId) ?? [])),
            place.at,
            place.now.length,
          );
    if (at === null || now?.kind !== "text")
      throw new WritingError("writing-changed-since");
    const size = Buffer.byteLength(place.was) + fileBytes(now);
    if (size > WRITING_LIMITS.text_bytes)
      throw new WritingError("writing-too-large");
    return (doc) => replaceAt(doc, fileId, at, place.now.length, place.was);
  }
}

function documentOf(base: Uint8Array | null): Y.Doc {
  const doc = new Y.Doc();
  if (base) Y.applyUpdate(doc, base);
  return doc;
}

const sameAsset = (now: AnyFile, content: FileContent): boolean =>
  now.kind === "asset" &&
  content.kind === "asset" &&
  now.sha256 === content.sha256;

function byFile(
  versions: readonly FileVersion[],
): ReadonlyMap<string, readonly FileVersion[]> {
  const files = new Map<string, FileVersion[]>();
  for (const version of versions) {
    const of = files.get(version.file_id);
    if (of) of.push(version);
    else files.set(version.file_id, [version]);
  }
  return files;
}
