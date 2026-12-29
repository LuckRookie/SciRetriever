import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "../logging/index.js";
import { pdfPageText } from "../proofread/pdf-page-text.js";
import {
  PDF_TEXT_MAX_PAGES,
  PdfTextError,
  type PdfText,
  type PdfTextReader,
} from "../proofread/pdf-text.js";
import type {
  PdfTextEntry,
  PdfTextOutcome,
  PdfTextTask,
} from "../storage/sqlite/pdf-text-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { divideReferences } from "./pdf-references.js";

const logger = createLogger("pdf-text");
/** A new PDF is found within this time; looking costs one small read. */
const LOOK_MS = 15_000;
/** Characters one write keeps, so that it is over in some 40 ms. */
const WRITE_CHARS = 60_000;
/** A PDF whose file was not there is looked for again after this time. */
const ABSENT_MS = 60 * 60_000;
/** The rest after each PDF is as long as the work was, between these. */
const REST_MS = [20, 1_000] as const;

type Asset = Exclude<PdfTextTask, { todo: "queue" }>["asset"];

/** A word broken over two lines is also found as the whole it is. */
const BROKEN = /(\p{L}+)-\n(\p{Ll}+)/gu;

/** What search keeps of some pages, in order; a page may begin in the list of references. */
function pageEntries(
  { pages }: Pick<PdfText, "pages">,
  inside: boolean,
): { readonly entries: readonly PdfTextEntry[]; readonly inside: boolean } {
  const entries: PdfTextEntry[] = [];
  for (const page of pages) {
    const { source, readable } = pdfPageText(page);
    if (!readable) continue;
    const text = source.toString("utf8"),
      divided = divideReferences(text, inside);
    inside = divided.stretches.at(-1)?.references ?? false;
    for (const references of [false, true]) {
      const part = divided.stretches
        .filter((stretch) => stretch.references === references)
        .map(({ start, end }) => text.slice(start, end))
        .join("\n")
        .replace(BROKEN, "$1-$2 $1$2");
      if (part.trim())
        entries.push({
          ...{ page: page.page, inside: divided.inside, references },
          text: part,
        });
    }
  }
  return { entries, inside };
}

/**
 * Reads the own text of the PDFs that have no parsed one into the index
 * (retrieval spec 4.9), one after another and slowly, and takes it out again
 * once there is a better one. What is to do stands in the catalog's queue, so
 * a stop loses nothing but the PDF in hand.
 */
export class PdfTextFill {
  private readonly stop = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  /** When their files were not there; they keep their places in the queue. */
  private readonly absent = new Map<string, number>();
  /** Without its reader nothing can be done until the program is installed anew. */
  private readerMissing = false;
  constructor(
    private readonly catalog: () => Pick<
      SqliteWorker,
      "pdfTextNext" | "writePdfText"
    >,
    private readonly pdfs: Pick<PdfTextReader, "read">,
    /** Others that write much go first, as for the index of parsed texts. */
    private readonly wait: () => boolean = () => false,
  ) {}

  start(delayMs = LOOK_MS): void {
    if (this.stop.signal.aborted || this.readerMissing) return;
    this.timer = setTimeout(() => {
      void this.run()
        .catch((error: unknown) => {
          if (!this.stop.signal.aborted)
            logger.warn("PDF texts not read", {
              code:
                error instanceof Error
                  ? error.message.slice(0, 120)
                  : "unknown",
            });
        })
        .finally(() => this.start());
    }, delayMs);
    this.timer.unref();
  }

  /** Works until the queue is empty, or holds only what cannot be read now. */
  run(): Promise<void> {
    this.running ??= this.work().finally(() => (this.running = undefined));
    return this.running;
  }

  async close(): Promise<void> {
    this.stop.abort();
    clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }

  private async work(): Promise<void> {
    const { signal } = this.stop,
      catalog = this.catalog();
    while (!this.wait()) {
      signal.throwIfAborted();
      for (const [asset_id, since] of this.absent)
        if (performance.now() - since > ABSENT_MS) this.absent.delete(asset_id);
      const next = await catalog.pdfTextNext([...this.absent.keys()]);
      if (!next) return;
      if (next.todo === "queue") {
        await catalog.writePdfText({ op: "queue" }, signal);
        continue;
      }
      const { todo, asset, position } = next,
        { asset_id } = asset;
      const began = performance.now();
      if (todo === "remove") await this.remove(asset_id);
      const result = todo === "read" ? await this.read(asset) : null;
      if (this.readerMissing) return;
      if (this.absent.has(asset_id)) continue;
      await catalog.writePdfText(
        { op: "settle", position, asset_id, result },
        signal,
      );
      if (todo === "none") continue;
      const [least, most] = REST_MS,
        rest = Math.min(most, Math.max(least, performance.now() - began));
      await delay(rest, undefined, { signal });
    }
  }

  private remove(asset_id: string) {
    return this.catalog().writePdfText(
      { op: "remove", asset_id },
      this.stop.signal,
    );
  }

  /**
   * Reads one PDF, some pages at a time; a book is never held whole. Null when
   * the file or the reader is not there. When the reader could not run it
   * throws, which ends the run with the queue as it is: the next look tries
   * again.
   */
  private async read({ asset_id, sha256 }: Asset): Promise<{
    readonly outcome: PdfTextOutcome;
    readonly page_count: number | null;
  } | null> {
    const { signal } = this.stop;
    let page_count: number | null = null,
      inside = false,
      found = false;
    try {
      for (let from = 1; from <= (page_count ?? 1); ) {
        const text = await this.pdfs.read(
          { asset_id, sha256 },
          { from, to: from + PDF_TEXT_MAX_PAGES - 1, background: true },
          signal,
        );
        // What an earlier rule or a stop left of it.
        if (page_count === null) await this.remove(asset_id);
        page_count = text.page_count;
        const read = pageEntries(text, inside);
        inside = read.inside;
        for (let at = 0; at < read.entries.length; ) {
          const start = at;
          for (let chars = 0; at < read.entries.length && chars < WRITE_CHARS; )
            chars += read.entries[at++]!.text.length;
          const entries = read.entries.slice(start, at);
          await this.catalog().writePdfText(
            { op: "write", asset_id, entries },
            signal,
          );
          found = true;
        }
        from = (text.pages.at(-1)?.page ?? page_count) + 1;
      }
    } catch (error) {
      if (!(error instanceof PdfTextError)) throw error;
      const { reason } = error;
      if (reason === "not-run") throw error;
      if (reason === "reader-missing") this.readerMissing = true;
      if (reason === "file-missing")
        this.absent.set(asset_id, performance.now());
      if (this.readerMissing || this.absent.has(asset_id)) return null;
      if (page_count === null) await this.remove(asset_id);
      logger.info("PDF without usable text", { code: reason, asset_id });
      return { outcome: reason === "locked" ? "locked" : "failed", page_count };
    }
    return { outcome: found ? "read" : "empty", page_count };
  }
}
