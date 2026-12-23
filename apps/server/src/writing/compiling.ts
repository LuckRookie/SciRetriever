import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  WritingCompile,
  WritingCompileStatus,
  WritingEngine,
  WritingPdfBox,
  WritingSourcePlace,
  WritingStatus,
} from "@sciretriever/contracts";
import { createLogger } from "../logging/index.js";
import type { AssetFiles } from "./assets.js";
import type { WritingCompiler } from "./compile/index.js";
import type { ManuscriptFile } from "./document.js";
import { WritingError } from "./errors.js";
import { mainFile } from "./latex.js";
import { mapLine } from "./lines.js";
import { compileMessage, type Rooms } from "./rooms.js";
import type { CompileRecord, WritingStore } from "./store.js";

const log = createLogger("writing.compile");

const QUIET_MS = 2_000;
const AT_ONCE = 2;

interface Work {
  timer?: ReturnType<typeof setTimeout> | undefined;
  queued?: WritingCompile | undefined;
  running?:
    | {
        readonly compile: WritingCompile;
        readonly sha256: string;
        readonly controller: AbortController;
      }
    | undefined;
  /** Of what runs: ends when nothing of it is left. */
  run?: Promise<void>;
  /** What was running when it was asked for again comes to its end first. */
  again?: boolean;
  /** Asked for by hand: the same content is compiled again too. */
  byHand?: boolean;
}

interface Content {
  readonly files: readonly ManuscriptFile[];
  readonly main: ManuscriptFile;
  readonly engine: WritingEngine | null;
  readonly sha256: string;
}

/** When a manuscript is compiled, and what came of it (technical 11 §4.1, 4.4). */
export class Compiling {
  private readonly works = new Map<string, Work>();
  private readonly queue: string[] = [];
  private readonly runs = new Set<Promise<void>>();
  /** Build folders on their way out. */
  private readonly removals = new Map<string, Promise<void>>();
  private available: WritingStatus["compile"] | undefined;
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly store: WritingStore,
    private readonly rooms: Rooms,
    private readonly assets: AssetFiles,
    private readonly compiler: WritingCompiler,
    private readonly quietMs = QUIET_MS,
  ) {}

  /** Asked again as long as something is missing: it may be installed since. */
  async probe(): Promise<WritingStatus["compile"]> {
    if (!this.available?.available)
      this.available = await this.compiler.probe();
    return this.available;
  }

  status(id: string): WritingCompileStatus {
    const work = this.works.get(id);
    const last = this.store.latestCompile(id);
    const made = this.kept(id);
    return {
      latest: work?.running?.compile ?? work?.queued ?? (last && shown(last)),
      pdf: made?.pdf
        ? {
            compile_id: made.compile_id,
            at: made.finished_at,
            pages: made.pdf.pages,
            bytes: made.pdf.bytes,
          }
        : null,
    };
  }

  /** The compile whose PDF is there: `builds/` may have been cleared. */
  private kept(id: string): CompileRecord | null {
    if (this.removals.has(id)) return null;
    const record = this.store.pdfCompile(id);
    return record?.pdf &&
      existsSync(join(this.root, "builds", id, record.pdf.path))
      ? record
      : null;
  }

  private content(id: string): Content | null {
    const row = this.store.row(id);
    if (!row || row.deleted_at) return null;
    const files = this.rooms.files(id);
    const main = mainFile(files, row.main_file);
    if (!main) return null;
    const hash = createHash("sha256").update(
      JSON.stringify([main.path, row.engine]),
    );
    for (const file of files)
      hash.update(
        JSON.stringify([
          file.path,
          file.kind,
          file.kind === "text" ? file.text : file.sha256,
        ]),
      );
    return { files, main, engine: row.engine, sha256: hash.digest("hex") };
  }

  /** Something changed, or a page opened: compile once it is quiet. */
  soon(id: string): void {
    if (this.closed || !this.rooms.isOpen(id)) return;
    const work = this.work(id);
    clearTimeout(work.timer);
    work.timer = setTimeout(() => {
      work.timer = undefined;
      if (this.rooms.isOpen(id)) void this.quietly(id);
      this.tidy(id);
    }, this.quietMs);
  }

  private async quietly(id: string): Promise<void> {
    try {
      if ((await this.probe()).available) this.request(id, false);
    } catch (error) {
      log.warn("automatic-compile-failed", {
        manuscript_id: id,
        code: (error as { code?: string }).code ?? "unknown",
      });
    }
  }

  /** Someone asked: what is running is out of date, and this goes first. */
  async now(id: string): Promise<void> {
    if (!(await this.probe()).available)
      throw new WritingError("writing-compile-unavailable");
    if (!this.content(id)) throw new WritingError("writing-no-main-file");
    this.request(id, true);
  }

  private request(id: string, byHand: boolean): void {
    if (this.closed) return;
    const work = this.work(id);
    clearTimeout(work.timer);
    work.timer = undefined;
    work.byHand ||= byHand;
    if (work.running) {
      const { sha256, controller } = work.running;
      if (!controller.signal.aborted && this.content(id)?.sha256 === sha256)
        return;
      work.again = true;
      if (byHand) controller.abort();
      return;
    }
    if (work.queued) {
      if (byHand) this.toFront(id);
      return;
    }
    const content = this.content(id);
    if (!content || this.isDone(id, content, work)) {
      work.byHand = false;
      this.tidy(id);
      return;
    }
    work.queued = {
      compile_id: randomUUID(),
      state: "queued",
      engine:
        content.engine ?? this.store.latestCompile(id)?.engine ?? "pdflatex",
      started_at: new Date().toISOString(),
      finished_at: null,
      problems: [],
    };
    this.queue.push(id);
    // Also when what it called off had to end first.
    if (work.byHand) this.toFront(id);
    this.next();
    this.tell(id);
  }

  private toFront(id: string): void {
    this.queue.splice(this.queue.indexOf(id), 1);
    this.queue.unshift(id);
  }

  /** The same content gives the same: only a failure is worth asking for again. */
  private isDone(id: string, content: Content, work: Work): boolean {
    const last = this.store.latestCompile(id);
    if (last?.content_sha256 !== content.sha256) return false;
    return last.state === "succeeded" ? this.kept(id) !== null : !work.byHand;
  }

  private next(): void {
    while (!this.closed && this.runs.size < AT_ONCE && this.queue.length) {
      const id = this.queue.shift()!;
      const work = this.work(id);
      const content = this.content(id);
      const queued = work.queued!;
      work.queued = undefined;
      work.byHand = false;
      if (!content) {
        this.tell(id);
        this.tidy(id);
        continue;
      }
      const controller = new AbortController();
      work.running = {
        compile: { ...queued, state: "running" },
        sha256: content.sha256,
        controller,
      };
      const run = this.run(id, queued, content, controller.signal)
        .catch((error: unknown) =>
          log.error("compile-not-recorded", {
            manuscript_id: id,
            code: (error as { code?: string }).code ?? "unknown",
          }),
        )
        .finally(() => {
          this.runs.delete(run);
          work.running = undefined;
          const { again } = work;
          work.again = false;
          if (again) this.request(id, false);
          this.tell(id);
          this.tidy(id);
          this.next();
        });
      this.runs.add(run);
      work.run = run;
      this.tell(id);
    }
  }

  private async run(
    id: string,
    queued: WritingCompile,
    content: Content,
    signal: AbortSignal,
  ): Promise<void> {
    const started_at = new Date().toISOString();
    const compileId = queued.compile_id;
    const buildDir = join(this.root, "builds", id);
    let record: CompileRecord;
    try {
      await this.removals.get(id);
      signal.throwIfAborted();
      await mkdir(buildDir, { recursive: true, mode: 0o700 });
      const made = await this.compiler.compile({
        compileId,
        buildDir,
        mainFile: content.main.path,
        engine: content.engine,
        files: content.files.map((file) =>
          file.kind === "text"
            ? { path: file.path, text: file.text }
            : { path: file.path, source: this.assets.path(file.sha256) },
        ),
        signal,
      });
      if (signal.aborted) return;
      record = {
        compile_id: compileId,
        state: made.state,
        engine: made.engine,
        started_at,
        finished_at: new Date().toISOString(),
        problems: made.problems,
        content_sha256: content.sha256,
        pdf: made.pdf && {
          pages: made.pdf.pages,
          bytes: made.pdf.bytes,
          path: within(buildDir, made.pdf.path),
          bbl: made.bbl && within(buildDir, made.bbl),
          sources: Object.fromEntries(
            content.files.flatMap((file) =>
              file.kind === "text"
                ? [[file.file_id, { path: file.path, text: file.text }]]
                : [],
            ),
          ),
        },
      };
    } catch (error) {
      if (signal.aborted) return;
      log.error("compile-broke-off", {
        manuscript_id: id,
        code: (error as { code?: string }).code ?? "unknown",
      });
      record = {
        compile_id: compileId,
        state: "failed",
        engine: queued.engine,
        started_at,
        finished_at: new Date().toISOString(),
        problems: [
          {
            severity: "error",
            file: null,
            line: null,
            message: "编译程序自己出了错，没有编译完。可以再试一次。",
            original: "The compiler stopped before it was done.",
          },
        ],
        content_sha256: content.sha256,
        pdf: null,
      };
    }
    this.store.recordCompile(id, record);
    if (record.pdf)
      await this.compiler
        .releaseOld(buildDir, compileId)
        .catch(() => log.warn("old-pdf-not-removed", { manuscript_id: id }));
  }

  /** The PDF of one compile, as long as it is the one kept. */
  pdf(id: string, compileId: string): string {
    return this.made(id, compileId).path;
  }

  bbl(id: string): string | null {
    const made = this.kept(id)?.pdf?.bbl;
    return made ? join(this.root, "builds", id, made) : null;
  }

  private made(id: string, compileId: string) {
    const record = this.kept(id);
    if (!record?.pdf || record.compile_id !== compileId)
      throw new WritingError("writing-not-found");
    const buildDir = join(this.root, "builds", id);
    return {
      buildDir,
      path: join(buildDir, record.pdf.path),
      sources: record.pdf.sources,
    };
  }

  async place(
    id: string,
    compileId: string,
    fileId: string,
    line: number,
  ): Promise<readonly WritingPdfBox[]> {
    const { buildDir, sources } = this.made(id, compileId);
    const then = sources[fileId];
    const now = this.text(id, fileId);
    if (!then || now === null) return [];
    return this.compiler.toPdf(
      buildDir,
      compileId,
      then.path,
      mapLine(now, then.text, line),
    );
  }

  async source(
    id: string,
    compileId: string,
    page: number,
    x: number,
    y: number,
  ): Promise<WritingSourcePlace | null> {
    const { buildDir, sources } = this.made(id, compileId);
    const found = await this.compiler.toSource(buildDir, compileId, page, x, y);
    const then =
      found &&
      Object.entries(sources).find(([, source]) => source.path === found.file);
    if (!then) return null;
    const now = this.text(id, then[0]);
    return now === null
      ? null
      : { file_id: then[0], line: mapLine(then[1].text, now, found.line) };
  }

  private text(id: string, fileId: string): string | null {
    const file = this.rooms.files(id).find((item) => item.file_id === fileId);
    return file?.kind === "text" ? file.text : null;
  }

  /** The manuscript was deleted: nothing of it runs or stays in `builds/`. */
  discard(id: string): void {
    const running = this.cancel(id);
    const removal = Promise.all([running, this.removals.get(id)])
      .then(() =>
        rm(join(this.root, "builds", id), { recursive: true, force: true }),
      )
      .catch((error: unknown) =>
        log.warn("builds-not-removed", {
          manuscript_id: id,
          code: (error as { code?: string }).code ?? "unknown",
        }),
      )
      .finally(() => {
        if (this.removals.get(id) === removal) this.removals.delete(id);
      });
    this.removals.set(id, removal);
  }

  private cancel(id: string): Promise<void> | undefined {
    const work = this.works.get(id);
    if (!work) return undefined;
    clearTimeout(work.timer);
    work.timer = undefined;
    work.again = false;
    if (work.queued) {
      work.queued = undefined;
      this.queue.splice(this.queue.indexOf(id), 1);
    }
    work.running?.controller.abort();
    this.tidy(id);
    return work.running && work.run;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const work of this.works.values()) {
      clearTimeout(work.timer);
      work.running?.controller.abort();
    }
    await Promise.allSettled([...this.runs, ...this.removals.values()]);
  }

  private work(id: string): Work {
    let work = this.works.get(id);
    if (!work) this.works.set(id, (work = {}));
    return work;
  }

  private tidy(id: string): void {
    const work = this.works.get(id);
    if (work && !work.timer && !work.queued && !work.running)
      this.works.delete(id);
  }

  private tell(id: string): void {
    if (!this.closed) this.rooms.broadcast(id, compileMessage(this.status(id)));
  }
}

function shown(record: CompileRecord): WritingCompile {
  return {
    compile_id: record.compile_id,
    state: record.state,
    engine: record.engine,
    started_at: record.started_at,
    finished_at: record.finished_at,
    problems: record.problems,
  };
}

function within(folder: string, path: string): string {
  const inside = relative(folder, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    throw new Error("compile result outside its folder");
  return inside;
}
