import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { FileStore } from "../storage/files/store.js";
import {
  VerifiedReaderError,
  type ScopedFileReader,
} from "../storage/files/reader.js";
import { resolveMupdfRuntime, type MupdfRuntime } from "./mupdf.js";
import {
  mupdfChildren,
  MupdfTimeout,
  mupdfTurn,
  onDemandChildren,
} from "./mupdf-turns.js";
import { GLYPH_RESTORE_HELPERS, runMupdfScript } from "./mupdf-script.js";

/** Pages one call reads at most; it also stops once `max_chars` is reached. */
export const PDF_TEXT_MAX_PAGES = 60;
const PAGE_CHARS = 40_000;
/** Kept below the runner's output limit at three UTF-8 bytes a character. */
const MAX_CHARS = 160_000;

export interface PdfTextRequest {
  /** Pages from 1, both included; `to` before `from` only counts the pages. */
  readonly from: number;
  readonly to: number;
  readonly max_chars?: number;
  readonly outline?: boolean;
}
export interface PdfTextPage {
  readonly page: number;
  /** The page's own text blocks in the file's order, each ending in a newline. */
  readonly blocks: readonly string[];
  /** The page holds more text than was read. */
  readonly cut: boolean;
}
interface PdfBookmark {
  readonly title: string;
  readonly level: number;
  readonly page: number;
}
export interface PdfText {
  readonly page_count: number;
  readonly pages: readonly PdfTextPage[];
  readonly bookmarks: readonly PdfBookmark[];
  /** It opens only with a password; nothing of it was read. */
  readonly locked: boolean;
}

const SCRIPT =
  String.raw`var doc=Document.openDocument(scriptArgs[0]);doc.disableJS();
var locked=doc.needsPassword(),N=locked?0:doc.countPages(),from=Number(scriptArgs[1]),to=Math.min(N,Number(scriptArgs[2])),budget=Number(scriptArgs[3]),limit=Number(scriptArgs[4]);
var pages=[],marks=[],restorePasses=0,total=0;` +
  GLYPH_RESTORE_HELPERS +
  String.raw`
function whole(s){var c=s.charCodeAt(s.length-1);return c>=55296&&c<=56319?s.slice(0,-1):s;}
for(var n=from;n<=to&&pages.length<${String(PDF_TEXT_MAX_PAGES)}&&(total<budget||!pages.length);n++){
  var page=doc.loadPage(n-1),blocks=[],size=0,unknown=0,cut=false;
  function add(s){if(size>=limit){cut=true;return;}if(!blocks.length)blocks.push('');blocks[blocks.length-1]+=s;size+=s.length;}
  page.toStructuredText().walk({beginTextBlock:function(){blocks.push('');},onChar:function(c){if(c==='\uFFFD')unknown++;add(c);},endLine:function(){add('\n');}});
  if(unknown>0){var restored=restorePage(page);if(restored.restored>0){
    blocks=[];size=0;var last=0;restored.lines.forEach(function(l){if(l.block!==last){blocks.push('');last=l.block;}add(l.text+'\n');});}}
  blocks=blocks.map(whole).filter(function(b){return /\S/.test(b);});
  total+=size;pages.push({page:n,blocks:blocks,cut:cut});
}
function walkOutline(items,level){for(var i=0;items&&i<items.length&&marks.length<300;i++){
  var it=items[i],at=-1;try{at=it.uri?doc.resolveLink(it.uri):-1;}catch(e){}
  var title=whole(String(it.title||'').slice(0,300)),last=marks[marks.length-1];
  // Some publishers repeat the paper's title for every heading.
  if(at>=0&&at<N&&title&&!(last&&last.title===title))marks.push({title:title,level:level,page:at+1});
  if(level<6)walkOutline(it.down,level+1);}}
if(!locked&&scriptArgs[5]==='1')walkOutline(doc.loadOutline(),1);
print(JSON.stringify({locked:!!locked,page_count:N,pages:pages,bookmarks:marks}));`;

/** The text layer of some pages: the PDF's own, unproofread. No model, no OCR. */
export async function readPdfText(
  runtime: MupdfRuntime,
  file: Pick<ScopedFileReader, "withDescriptor">,
  request: PdfTextRequest,
  signal: AbortSignal,
): Promise<PdfText> {
  // The script is ours and its input reaches it only through MuPDF, so its
  // JSON needs no second parse beyond what the runner checks.
  return (await file.withDescriptor((descriptor) =>
    runMupdfScript(
      runtime,
      SCRIPT,
      [
        String(request.from),
        String(request.to),
        String(Math.min(request.max_chars ?? MAX_CHARS, MAX_CHARS)),
        String(PAGE_CHARS),
        request.outline ? "1" : "0",
      ],
      descriptor,
      signal,
    ),
  )) as PdfText;
}

export class PdfTextError extends Error {
  constructor(
    readonly reason:
      | "reader-missing"
      | "file-missing"
      | "timeout"
      | "failed"
      | "locked",
    options?: ErrorOptions,
  ) {
    super(`pdf-text-${reason}`, options);
  }
}
/** Reads stored PDFs on demand; it writes nothing and keeps nothing. */
export class PdfTextReader {
  private runtime: MupdfRuntime | undefined;
  constructor(
    private readonly database: Pick<SqliteWorker, "getAsset">,
    private readonly files: Pick<FileStore, "withVerifiedFile">,
    private readonly timeoutMs = 30_000,
  ) {}
  async read(
    asset: { readonly asset_id: string; readonly sha256: string },
    request: PdfTextRequest,
    signal?: AbortSignal,
  ): Promise<PdfText> {
    signal?.throwIfAborted();
    const stored = await this.database.getAsset(asset.asset_id);
    if (
      !stored ||
      stored.sha256 !== asset.sha256 ||
      stored.media_type !== "application/pdf"
    )
      throw new PdfTextError("file-missing");
    const runtime = (this.runtime ??= await resolveMupdfRuntime());
    if (!runtime) throw new PdfTextError("reader-missing");
    let read: PdfText;
    try {
      read = await mupdfTurn(
        [onDemandChildren, mupdfChildren],
        (stop) =>
          this.files.withVerifiedFile(
            stored.path,
            {
              sha256: stored.sha256,
              byte_size: stored.size_bytes,
              media_type: stored.media_type,
            },
            (file) => readPdfText(runtime, file, request, stop),
            { signal: stop },
          ),
        this.timeoutMs,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw new PdfTextError(
        error instanceof MupdfTimeout
          ? "timeout"
          : error instanceof VerifiedReaderError
            ? "file-missing"
            : "failed",
        { cause: error },
      );
    }
    if (read.locked) throw new PdfTextError("locked");
    // What MuPDF makes of a file it could not repair.
    if (!read.page_count) throw new PdfTextError("failed");
    return read;
  }
}
