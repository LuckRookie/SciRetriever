import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type { AttachmentFileItem } from "@sciretriever/contracts";
import {
  Button,
  Icon,
  IconButton,
  Skeleton,
} from "../../../components/index.js";
import {
  dayText,
  fileType,
  leafKind,
  readAttachmentBlob,
  sizeText,
  textKind,
  downloadAttachment,
  type LeafKind,
} from "../../../data/attachments.js";
import { useApi } from "../../../data/query.js";
import { errorMessage } from "../../../strings.js";
import { markdown } from "../../../../reading/markdown.js";
import { sheetGeometry } from "../geometry.js";
import { ViewText } from "../ReaderPageHeader.js";
import type { LeafPdf } from "./leaf-pdf.js";
import { fileIcon } from "./AttachmentsTab.js";

/** “在案头上” — alone in the text's place, or beside it on the right. */
export type LeafPlacement = "alone" | "beside";

/** At most this many rows of a table are drawn (reading-experience 3.10). */
export const TABLE_ROWS = 1000;

/** The header's right end (reading-experience 3.10 table “页眉左 / 右”). */
function rightText(kind: LeafKind, file: AttachmentFileItem): string {
  if (kind === "snapshot") return "网页快照";
  if (kind === "image") return "图片";
  return fileType(file);
}

/**
 * A leaf's page header (reading-experience 1.2, 3.10): the attachment's name
 * at the left, what it is at the right; beside the text, a close button at
 * the right end; alone, the one line under the rule says “附件 · 名称” with
 * “回到正文”, and stays.
 */
function LeafHeader({
  file,
  kind,
  placement,
  pdf,
  pageEdit,
  onClose,
}: {
  file: AttachmentFileItem;
  kind: LeafKind;
  placement: LeafPlacement;
  pdf: LeafPdf["pdf"];
  /** Bumped to put the focus in the page field (`G`, 跳到页码). */
  pageEdit: number;
  onClose: () => void;
}) {
  return (
    <>
      <span className="reader-page-header-source" title={file.label}>
        {file.label}
      </span>
      <span className="reader-page-header-view">
        {kind === "pdf" ? (
          <ViewText
            kind="pdf"
            pdf={pdf}
            level={null}
            reading="original"
            scaleText={null}
            pageEdit={pageEdit}
            layer={null}
          />
        ) : (
          <span>{rightText(kind, file)}</span>
        )}
        {placement === "beside" ? (
          <IconButton
            aria-label="关闭附件"
            tip="关闭"
            className="reader-leaf-close"
            onPress={onClose}
          >
            <Icon name="close" />
          </IconButton>
        ) : null}
      </span>
      {placement === "alone" ? (
        <p className="reader-page-header-line" role="status">
          <span
            className="reader-page-header-line-text"
            title={`附件 · ${file.label}`}
          >
            附件 · {file.label}
          </span>
          <button
            type="button"
            className="reader-page-header-action"
            onClick={onClose}
          >
            回到正文
          </button>
        </p>
      ) : null}
    </>
  );
}

/**
 * A leaf on the desk (reading-experience 3.10; page specs “附件”): a sheet
 * like the text's, its own header, and on it the attachment as what it is —
 * a PDF in the PDF view, a snapshot as a cutting, an image as a plate, a
 * text as text or a table, anything else a file card.
 */
export function Leaf({
  file,
  placement,
  pdf,
  pdfScroller,
  sheetScroller,
  pageEdit = 0,
  onClose,
  fontSize,
  columnEm,
}: {
  file: AttachmentFileItem;
  placement: LeafPlacement;
  /** The PDF leaf's engine (leaf-pdf.ts); its scroll area is given here. */
  pdf: LeafPdf;
  pdfScroller: (element: HTMLDivElement | null) => void;
  /** Any other leaf's scroll area, for the keys and the find bar. */
  sheetScroller?: (element: HTMLElement | null) => void;
  pageEdit?: number;
  onClose: () => void;
  fontSize: number;
  columnEm: number;
}) {
  const kind = leafKind(file);
  const header = (
    <LeafHeader
      file={file}
      kind={kind}
      placement={placement}
      pdf={pdf.pdf}
      pageEdit={pageEdit}
      onClose={onClose}
    />
  );
  if (kind === "pdf")
    return (
      <div
        className="reader-leaf"
        data-placement={placement}
        data-kind="pdf"
        aria-label={`附件：${file.label}`}
      >
        <div
          ref={pdfScroller}
          data-mode="pdf"
          className="reading-scroll reader-engine-body reader-leaf-scroll"
        />
        {pdf.header ? createPortal(header, pdf.header) : null}
        {pdf.issue ? (
          <div className="reader-leaf-cover">
            <LeafFailed onRetry={pdf.retry} />
          </div>
        ) : !pdf.ready ? (
          <div className="reader-leaf-cover" aria-hidden={!!pdf.header}>
            <Skeleton label="正在读取附件" rows={8} />
          </div>
        ) : null}
      </div>
    );
  return (
    <SheetLeaf
      file={file}
      kind={kind}
      placement={placement}
      header={header}
      fontSize={fontSize}
      columnEm={columnEm}
      {...(sheetScroller ? { onScroller: sheetScroller } : {})}
    />
  );
}

function LeafFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="reader-leaf-failed" role="alert">
      <p>无法读取此附件</p>
      <Button size="compact" onPress={onRetry}>
        重试
      </Button>
    </div>
  );
}

/**
 * A sheet's geometry from its own scroll area's width, as the text's is
 * (spec 1.1): leaves and the note's sheet.
 */
export function useSheetGeometry(
  scroller: RefObject<HTMLElement | null>,
  fontSize: number,
  columnEm: number,
) {
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const apply = () => {
      const width = element.clientWidth;
      if (!width) return;
      const g = sheetGeometry(width, fontSize, columnEm),
        style = element.style;
      style.setProperty("--sheet-width", `${g.sheet}px`);
      style.setProperty("--sheet-left", `${g.left}px`);
      style.setProperty("--sheet-margin-left", `${g.marginLeft}px`);
      style.setProperty("--sheet-margin-right", `${g.marginRight}px`);
      style.setProperty("--sheet-column", `${g.column}px`);
      style.setProperty("--sheet-header-indent", `${g.headerIndent}px`);
      element.dataset.sheet = g.tier;
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scroller, fontSize, columnEm]);
}

/** Every leaf but the PDF: a sheet with the text's geometry (spec 1.1). */
function SheetLeaf({
  file,
  kind,
  placement,
  header,
  fontSize,
  columnEm,
  onScroller,
}: {
  file: AttachmentFileItem;
  kind: Exclude<LeafKind, "pdf">;
  placement: LeafPlacement;
  header: ReactNode;
  fontSize: number;
  columnEm: number;
  onScroller?: (element: HTMLElement | null) => void;
}) {
  const api = useApi();
  const scroller = useRef<HTMLDivElement>(null);
  useSheetGeometry(scroller, fontSize, columnEm);
  useLayoutEffect(() => {
    onScroller?.(scroller.current);
    return () => onScroller?.(null);
  }, [onScroller]);
  // The bytes are read when the leaf is opened (reading-experience 3.10).
  const bytes = useQuery({
    queryKey: ["attachment-bytes", file.attachment_id, file.sha256],
    queryFn: ({ signal }) => readAttachmentBlob(api, file, signal),
    enabled: kind !== "other",
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });
  let content: ReactNode;
  if (kind === "other") content = <FileCard file={file} />;
  else if (bytes.isPending)
    content = <Skeleton label="正在读取附件" rows={8} />;
  else if (bytes.isError)
    content = <LeafFailed onRetry={() => void bytes.refetch()} />;
  else if (kind === "image")
    content = <ImagePlate file={file} blob={bytes.data} />;
  else if (kind === "snapshot")
    content = <Snapshot file={file} blob={bytes.data} />;
  else content = <TextLeaf file={file} blob={bytes.data} />;
  return (
    <div
      className="reader-leaf"
      data-placement={placement}
      data-kind={kind}
      aria-label={`附件：${file.label}`}
    >
      <div
        ref={scroller}
        className="reading-scroll reader-leaf-scroll"
        data-mode="leaf"
        style={{ "--reading-font-size": `${fontSize}px` } as CSSProperties}
      >
        <div className="reader-leaf-sheet">
          <header className="reader-page-header">{header}</header>
          <div className="reader-leaf-body">{content}</div>
        </div>
      </div>
    </div>
  );
}

/** “类型 · 大小 · 加入日期” (page specs “各行的写法”). */
const fileLine = (file: AttachmentFileItem) =>
  `${fileType(file)} · ${sizeText(file.byte_size)} · ${dayText(file.added_at)}加入`;

/** Reading-experience 3.10 “其他格式”: what it is, and the way to get it. */
function FileCard({ file }: { file: AttachmentFileItem }) {
  const api = useApi();
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <div className="reader-leaf-card">
      <Icon
        name={fileIcon({ kind: "file", key: "", file })}
        className="reader-leaf-card-icon"
      />
      <p className="reader-leaf-card-name">{file.label}</p>
      <p className="reader-leaf-card-line">{fileLine(file)}</p>
      {file.source_ref?.startsWith("zotero:") ? (
        <p className="reader-leaf-card-line">来自 Zotero</p>
      ) : null}
      <p className="reader-leaf-card-note">此格式不能在网页中预览</p>
      <Button
        icon={<Icon name="download" />}
        onPress={() =>
          downloadAttachment(api, file).catch((error) =>
            setFailed(errorMessage(error)),
          )
        }
      >
        下载
      </Button>
      {failed ? (
        <p className="reader-leaf-card-note" role="alert">
          {failed}
        </p>
      ) : null}
    </div>
  );
}

/** An object URL for the bytes while shown. */
function useBlobUrl(blob: Blob | null): string | null {
  const url = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob]);
  useEffect(() => () => (url ? URL.revokeObjectURL(url) : undefined), [url]);
  return url;
}

/**
 * Reading-experience 3.10 “图片”: a plate, centred over the column and the
 * right margin, never larger than it is; pressed, it shows at its own size
 * (the sheet scrolls sideways) and back to fit.
 */
function ImagePlate({ file, blob }: { file: AttachmentFileItem; blob: Blob }) {
  const url = useBlobUrl(blob);
  const [actual, setActual] = useState(false);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  return (
    <figure className="reader-leaf-plate" data-actual={actual || undefined}>
      <button
        type="button"
        className="reader-leaf-plate-image"
        aria-label={actual ? "适合宽度" : "实际大小"}
        aria-pressed={actual}
        onClick={() => setActual((value) => !value)}
      >
        {url ? (
          <img
            src={url}
            alt={file.label}
            onLoad={(event) =>
              setSize({
                w: event.currentTarget.naturalWidth,
                h: event.currentTarget.naturalHeight,
              })
            }
          />
        ) : null}
      </button>
      <figcaption>
        {[
          file.label,
          size
            ? `${size.w.toLocaleString()} × ${size.h.toLocaleString()}`
            : null,
          sizeText(file.byte_size),
        ]
          .filter(Boolean)
          .join(" · ")}
      </figcaption>
    </figure>
  );
}

/**
 * The policy a snapshot is shown under, on top of the page's own: no
 * scripts (the frame's sandbox has no `allow-scripts`), nothing fetched
 * from outside (product interface “附件与笔记”).
 */
const SNAPSHOT_POLICY =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:";
export function snapshotDocument(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_POLICY}">`;
  const head = /<head(?:\s[^>]*)?>/iu.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + meta + html.slice(at);
  }
  return meta + html;
}

/**
 * Reading-experience 3.10 “网页快照”: a cutting — a line in small secondary
 * type above it, then the page in a sandboxed frame as wide as the column
 * and the right margin, as tall as its content, scrolled with the desk.
 */
function Snapshot({ file, blob }: { file: AttachmentFileItem; blob: Blob }) {
  const [page, setPage] = useState<Blob | null>(null);
  useEffect(() => {
    let live = true;
    void blob.text().then((html) => {
      if (live)
        setPage(new Blob([snapshotDocument(html)], { type: "text/html" }));
    });
    return () => {
      live = false;
    };
  }, [blob]);
  const url = useBlobUrl(page);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let observer: ResizeObserver | null = null;
    const measure = () => {
      const root = element.contentDocument?.documentElement;
      if (!root) return;
      // The page's own height (its root box), not the frame's viewport.
      const fit = () =>
        setHeight(
          Math.max(120, Math.ceil(root.getBoundingClientRect().height)),
        );
      fit();
      observer?.disconnect();
      observer = new ResizeObserver(fit);
      observer.observe(root);
    };
    element.addEventListener("load", measure);
    return () => {
      element.removeEventListener("load", measure);
      observer?.disconnect();
    };
  }, [url]);
  return (
    <div className="reader-leaf-snapshot">
      <p className="reader-leaf-caption">
        网页快照 · 保存于 {dayText(file.added_at)} · 不运行脚本、不加载外部资源
      </p>
      {url ? (
        <iframe
          ref={frame}
          title={file.label}
          src={url}
          // No `allow-scripts`: nothing in the page runs. Same origin only
          // so the frame's height can follow its content.
          sandbox="allow-same-origin"
          referrerPolicy="no-referrer"
          style={{ height }}
        />
      ) : (
        <Skeleton label="正在读取附件" rows={8} />
      )}
    </div>
  );
}

/** One row of a CSV or TSV: quoted fields may hold the separator, quotes and line breaks. */
export function parseTable(
  text: string,
  separator: "," | "\t",
  limit = TABLE_ROWS + 1,
): { rows: string[][]; total: number } {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    total = 0,
    i = 0;
  const end = () => {
    row.push(field);
    field = "";
  };
  const close = () => {
    end();
    if (!(row.length === 1 && row[0] === "")) {
      total += 1;
      if (rows.length < limit) rows.push(row);
    }
    row = [];
  };
  for (; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === separator) end();
    else if (c === "\n") close();
    else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length) close();
  return { rows, total };
}

/**
 * Reading-experience 3.10 “文本”: `.md` set as text, read only; `.txt` and
 * `.json` as they are in monospace; `.csv` and `.tsv` as a table of at most
 * 1,000 rows. Bytes that are not UTF-8 make it a file card.
 */
function TextLeaf({ file, blob }: { file: AttachmentFileItem; blob: Blob }) {
  const [text, setText] = useState<string | null | false>(null);
  useEffect(() => {
    let live = true;
    void blob.arrayBuffer().then((buffer) => {
      if (!live) return;
      try {
        setText(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
      } catch {
        setText(false);
      }
    });
    return () => {
      live = false;
    };
  }, [blob]);
  const kind = textKind(file);
  if (text === null) return <Skeleton label="正在读取附件" rows={8} />;
  if (text === false || !kind) return <FileCard file={file} />;
  if (kind === "md")
    return (
      <article
        className="reading-article reader-leaf-markdown"
        // Raw markup is escaped and links kept to http(s) (markdown.ts).
        dangerouslySetInnerHTML={{
          __html: markdown.parse(text, { async: false }) as string,
        }}
      />
    );
  if (kind === "csv" || kind === "tsv") {
    const { rows, total } = parseTable(text, kind === "csv" ? "," : "\t");
    const [head, ...body] = rows;
    const data = body.slice(0, TABLE_ROWS);
    const count = Math.max(0, total - 1);
    return (
      <div className="reader-leaf-table">
        <div className="reader-leaf-table-scroll">
          <table>
            {head ? (
              <thead>
                <tr>
                  {head.map((cell, index) => (
                    <th key={index}>{cell}</th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {data.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {count > TABLE_ROWS ? (
          <p className="reader-leaf-caption">
            仅显示前 {TABLE_ROWS.toLocaleString()} 行，共{" "}
            {count.toLocaleString()} 行
          </p>
        ) : null}
      </div>
    );
  }
  return <pre className="reader-leaf-plain">{text}</pre>;
}
