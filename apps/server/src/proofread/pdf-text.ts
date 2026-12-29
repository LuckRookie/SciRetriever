import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { FileStore } from "../storage/files/store.js";
import {
  ProvenFiles,
  VerifiedReaderError,
  type ScopedFileReader,
} from "../storage/files/reader.js";
import { resolveMupdfRuntime, type MupdfRuntime } from "./mupdf.js";
import {
  backgroundTurn,
  MupdfBusy,
  mupdfChildren,
  MupdfTimeout,
  mupdfTurn,
  onDemandChildren,
} from "./mupdf-turns.js";
import {
  GLYPH_RESTORE_HELPERS,
  MupdfGaveUp,
  runMupdfScript,
} from "./mupdf-script.js";

/** Pages one call reads at most; it also stops once `max_chars` is reached. */
export const PDF_TEXT_MAX_PAGES = 60;
const PAGE_CHARS = 40_000;
/** Kept below the runner's output limit at three UTF-8 bytes a character. */
const MAX_CHARS = 160_000;

export interface PdfTextRequest {
  /** Pages from 1, both included; `to` before `from` only counts the pages. */
  readonly from: number;
  readonly to: number;
  /** Of these pages only the ones named, in rising order. */
  readonly only?: readonly number[];
  readonly max_chars?: number;
  readonly outline?: boolean;
  /** Nobody waits for it: everything else goes first. */
  readonly background?: true;
  /** Which of the signs of page `from` to find on it, counted as `signsOf` does. */
  readonly signs?: { readonly from: number; readonly to: number };
}
/** Left, top, right and bottom from the top left corner of the page as shown. */
export type PdfBox = readonly [number, number, number, number];
/** Where signs stand on a page, with everything needed to check that it is them. */
interface PdfSigns {
  /** All signs from the top of the page to the last one asked for. */
  readonly text: string;
  /** One box for each line of those asked for. */
  readonly boxes: readonly PdfBox[];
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
  readonly signs?: PdfSigns;
}

/** The signs of a text that can be seen, the same however it was put in order. */
export const signsOf = (text: string) => text.replace(/[\s\p{Cc}\u00AD]/gu, "");
/** The others by their codes: MuPDF's own JavaScript misreads such a pattern. */
const SHAPELESS = [...Array(0x10000).keys()].filter(
  (code) => !signsOf(String.fromCharCode(code)),
);

const SCRIPT =
  String.raw`var doc=Document.openDocument(scriptArgs[0]);doc.disableJS();
var locked=doc.needsPassword(),N=locked?0:doc.countPages(),from=Number(scriptArgs[1]),to=Math.min(N,Number(scriptArgs[2])),budget=Number(scriptArgs[3]),limit=Number(scriptArgs[4]);
var pages=[],marks=[],restorePasses=0,total=0,first=Number(scriptArgs[6]),end=Number(scriptArgs[7]),signs,only=scriptArgs[8]?scriptArgs[8].split(',').map(Number):null;
// As high as the Web page's own selection is, whatever the font says of itself, but not beyond the page.
function locate(page){var b=page.getBounds(),text='',boxes=[],box=null,upright;
  function grow(x,y){x=Math.max(0,Math.min(b[2],x)-b[0]);y=Math.max(0,Math.min(b[3],y)-b[1]);box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);box[2]=Math.max(box[2],x);box[3]=Math.max(box[3],y);}
  page.toStructuredText().walk({beginLine:function(area,vertical){box=null;upright=!vertical;},onChar:function(c,o,f,size,q){
    for(var i=0;i<c.length&&text.length<end;i++){if(shapeless.indexOf(c.charCodeAt(i))>=0)continue;text+=c[i];if(text.length<=first)continue;
      if(!box)boxes.push(box=[1e9,1e9,-1e9,-1e9]);
      var x=q[0]-q[4],y=q[1]-q[5],h=Math.sqrt(x*x+y*y)||1,base=((o[0]-q[4])*x+(o[1]-q[5])*y)/h,top=upright?base+0.87*size:h,low=upright?base-0.22*size:0;
      for(var k=4;k<8;k+=2){grow(q[k]+x/h*top,q[k+1]+y/h*top);grow(q[k]+x/h*low,q[k+1]+y/h*low);}}}});
  return {text:text,boxes:boxes};}
var shapeless=${JSON.stringify(SHAPELESS)};` +
  GLYPH_RESTORE_HELPERS +
  String.raw`
function whole(s){var c=s.charCodeAt(s.length-1);return c>=55296&&c<=56319?s.slice(0,-1):s;}
for(var n=from;n<=to&&pages.length<${String(PDF_TEXT_MAX_PAGES)}&&(total<budget||!pages.length);n++){
  if(only&&only.indexOf(n)<0)continue;
  var page=doc.loadPage(n-1),blocks=[],size=0,unknown=0,cut=false;
  function add(s){if(size>=limit){cut=true;return;}if(size+s.length>limit){cut=true;s=s.slice(0,limit-size);}if(!blocks.length)blocks.push('');blocks[blocks.length-1]+=s;size+=s.length;}
  // By the line: MuPDF's own JavaScript copies a string whenever something is added to it.
  var line='';
  page.toStructuredText().walk({beginTextBlock:function(){blocks.push('');},onChar:function(c){if(c==='\uFFFD')unknown++;line+=c;},endLine:function(){add(line+'\n');line='';}});
  if(unknown>0){var restored=restorePage(page);if(restored.restored>0){
    blocks=[];size=0;var last=0;restored.lines.forEach(function(l){if(l.block!==last){blocks.push('');last=l.block;}add(l.text+'\n');});}}
  if(end&&n===from)signs=locate(page);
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
print(JSON.stringify({locked:!!locked,page_count:N,pages:pages,bookmarks:marks,signs:signs}));`;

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
        String(request.signs?.from ?? 0),
        String(request.signs?.to ?? 0),
        (request.only ?? []).join(","),
      ],
      descriptor,
      signal,
      request.background,
    ),
  )) as PdfText;
}

export class PdfTextError extends Error {
  constructor(
    readonly reason:
      | "reader-missing"
      | "file-missing"
      /** The machine had no room for it or no process; the PDF is not at fault. */
      | "not-run"
      | "timeout"
      | "failed"
      | "locked",
    options?: ErrorOptions,
  ) {
    super(`pdf-text-${reason}`, options);
  }
}
/**
 * In the background a busy machine may leave a reader waiting for minutes:
 * there its limit of processor time is what ends one that does not finish.
 */
const BACKGROUND_MS = 5 * 60_000;
/** A PDF is hashed once in the life of this process, whoever reads it. */
const proven = new ProvenFiles();
/** Reads stored PDFs on demand; it writes nothing and keeps nothing of them. */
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
      const work = (stop: AbortSignal) =>
        this.files.withVerifiedFile(
          stored.path,
          {
            sha256: stored.sha256,
            byte_size: stored.size_bytes,
            media_type: stored.media_type,
          },
          (file) => readPdfText(runtime, file, request, stop),
          { signal: stop, proven },
        );
      read = await (request.background
        ? backgroundTurn(work, BACKGROUND_MS, signal)
        : mupdfTurn(
            [onDemandChildren, mupdfChildren],
            work,
            this.timeoutMs,
            signal,
          ));
    } catch (error) {
      signal?.throwIfAborted();
      throw new PdfTextError(
        error instanceof MupdfBusy
          ? "not-run"
          : error instanceof MupdfTimeout
            ? "timeout"
            : error instanceof VerifiedReaderError
              ? "file-missing"
              : error instanceof MupdfGaveUp
                ? "failed"
                : "not-run",
        { cause: error },
      );
    }
    if (read.locked) throw new PdfTextError("locked");
    // What MuPDF makes of a file it could not repair.
    if (!read.page_count) throw new PdfTextError("failed");
    return read;
  }
}
