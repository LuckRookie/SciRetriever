import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  Button,
  ErrorNotice,
  Icon,
  IconButton,
} from "../../components/index.js";
import type { ApiClient } from "../../data/api.js";
import {
  attachmentCountText,
  attachmentCounts,
  useAttachments,
} from "../../data/attachments.js";
import { paperTitle, readLiterature } from "../../data/library.js";
import { useApi } from "../../data/query.js";
import type { PaperEvidence } from "../../data/search-evidence.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { BibliographyContent } from "../bibliography/Bibliography.js";
import { openAttachmentsTab } from "../reader/open-attachment.js";
import type { OpenPaper } from "../retrieval/EvidenceLine.js";
import { PaperHits, useMarkedAbstract } from "../retrieval/PaperHits.js";
import { openFolder, usePaperFolders } from "./Folders.js";
import { acquireLabel, needsPdf } from "./row-actions.js";
import { previewSubject } from "./shown.js";
import { DeletedLine } from "./Trash.js";

/**
 * The preview's read, made outside the component: the query a row leaves
 * behind keeps the client and the id, not a render of the page and the rows
 * it held then (page specs “页面上留着的行”).
 */
const paperQuery = (api: ApiClient, id: string) => ({
  queryKey: ["literature", id],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    readLiterature(api, id, signal),
  placeholderData: keepPreviousData,
});
/**
 * Each paper is shown from its top; over the list the preview takes the
 * focus, and Esc closes it.
 */
function usePreviewPanel(
  panel: RefObject<HTMLElement | null>,
  docked: boolean,
  shown: string,
  onClose: () => void,
) {
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [panel, shown]);
  useEffect(() => {
    // Beside the list it is part of the page: it takes no focus and Esc
    // leaves it where it is.
    if (docked) return;
    panel.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"], [role="menu"]')
      ) {
        // The preview closes first; the selection stays.
        event.preventDefault();
        close.current();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [docked, panel]);
}
/**
 * The preview beside the list (page specs “文献库”): no veil over the page, so
 * another row's preview is one press away; ↑ and ↓ move to the paper before
 * or after; Esc or the close button returns to the row.
 */
export function LibraryPreview({
  id,
  docked,
  mutable,
  evidence,
  onDrawn,
  deleted,
  onRestore,
  restoring,
  onClose,
  onOpen,
  onAcquire,
  onUpload,
}: {
  id: string;
  /** Standing beside the list (wide) rather than opened over it. */
  docked: boolean;
  mutable: boolean;
  /** Why each row of a search was found. */
  evidence: ReadonlyMap<string, PaperEvidence>;
  onDrawn: (id: string) => () => void;
  /** In 最近删除: when and from where, and “恢复” in place of “获取 PDF”. */
  deleted: boolean;
  onRestore: (id: string) => void;
  restoring: boolean;
  onClose: () => void;
  onOpen: OpenPaper;
  onAcquire: (id: string, title: string) => void;
  onUpload: (id: string, title: string) => void;
}) {
  const api = useApi();
  const panel = useRef<HTMLElement>(null);
  const preview = useQuery(paperQuery(api, id));
  // What shows, its title and the id each action sends are one record; while
  // the asked paper is read, the one shown before stays but does nothing.
  const subject = previewSubject(preview.data, id);
  const item = subject?.item;
  const title = item ? paperTitle(item) : "";
  const shownId = subject?.id ?? id;
  usePreviewPanel(panel, docked, shownId, onClose);
  const waiting = !subject?.current || preview.isPlaceholderData;
  const found = evidence.get(shownId);
  const abstract = useMarkedAbstract(found, shownId);
  useEffect(() => onDrawn(shownId), [onDrawn, shownId]);
  return (
    <aside
      ref={panel}
      tabIndex={-1}
      className="library-preview"
      data-docked={docked || undefined}
      role="region"
      aria-label="文献预览"
      aria-busy={preview.isFetching}
    >
      {/* Docked, the page's own button closes the column from this corner;
          the header only keeps its room. */}
      <div className="library-preview-header">
        {docked ? null : (
          <>
            <span>↑ ↓ 上一篇、下一篇</span>
            <IconButton
              aria-label="关闭预览"
              variant="text"
              icon={<Icon name="close" />}
              onPress={onClose}
            />
          </>
        )}
      </div>
      {preview.isPending ? (
        <p role="status">正在读取…</p>
      ) : preview.isError ? (
        <ErrorNotice
          message={errorMessage(preview.error)}
          onRetry={() => void preview.refetch()}
        />
      ) : item ? (
        <>
          <BibliographyContent
            item={item}
            attachments={
              <AttachmentsLine item={item} title={title} disabled={waiting} />
            }
            abstract={abstract}
            hits={
              found ? (
                <PaperHits
                  key={`${shownId} ${found.words}`}
                  evidence={found}
                  paper={{ id: shownId, title }}
                  onOpen={onOpen}
                />
              ) : null
            }
            {...(deleted ? { place: <DeletedLine detail={item} /> } : {})}
            actions={
              <>
                {/* Not the page's primary: the selection bar and the
                    dialogs have theirs (design core, one primary a page). */}
                <Button
                  isDisabled={waiting}
                  onPress={() => onOpen(shownId, undefined, undefined, title)}
                >
                  打开阅读
                </Button>
                {deleted ? (
                  mutable ? (
                    <Button
                      isDisabled={waiting}
                      isPending={restoring}
                      onPress={() => onRestore(shownId)}
                    >
                      恢复
                    </Button>
                  ) : null
                ) : mutable && needsPdf(item) ? (
                  // Getting it, then uploading it; once the automatic
                  // routes found none, uploading comes first and getting
                  // it again stays (2-B8, 2-D8).
                  <PdfActions
                    item={item}
                    disabled={waiting}
                    onAcquire={() => onAcquire(shownId, title)}
                    onUpload={() => onUpload(shownId, title)}
                  />
                ) : null}
              </>
            }
            folders={<FoldersLine ids={item.folder_ids} disabled={waiting} />}
          />
        </>
      ) : null}
    </aside>
  );
}
/** The right column's way to a PDF: in the order the row's menu has them. */
function PdfActions({
  item,
  disabled,
  onAcquire,
  onUpload,
}: {
  item: LiteratureSearchItem;
  disabled: boolean;
  onAcquire: () => void;
  onUpload: () => void;
}) {
  const acquire = (
    <Button key="acquire" isDisabled={disabled} onPress={onAcquire}>
      {acquireLabel(item)}
    </Button>
  );
  const upload = (
    <Button key="upload" isDisabled={disabled} onPress={onUpload}>
      上传 PDF…
    </Button>
  );
  return <>{item.needs_manual_pdf ? [upload, acquire] : [acquire, upload]}</>;
}
/**
 * “文件夹” (page specs “右栏”): the path of each folder the paper is in, a
 * press opening that folder in the library; no line when it is in none.
 */
function FoldersLine({
  ids,
  disabled,
}: {
  ids: readonly string[] | undefined;
  /** The preview is still reading another paper. */
  disabled: boolean;
}) {
  const paths = usePaperFolders(ids);
  if (!paths.length) return null;
  return (
    <p className="bibliography-folders" role="group" aria-label="文件夹">
      <span>文件夹</span>
      {paths.map((path) => (
        <Button
          key={path.id}
          variant="text"
          size="compact"
          isDisabled={disabled}
          onPress={() => openFolder(path.id)}
        >
          {path.label}
        </Button>
      ))}
    </p>
  );
}
/**
 * “附件 n（笔记 a · 文件 b · 链接 c）” (page specs “右栏”): a text button that
 * opens the paper on its attachments tab; no line when it holds none. Read
 * only for a paper that holds something besides nothing at all.
 */
function AttachmentsLine({
  item,
  title,
  disabled,
}: {
  item: LiteratureSearchItem;
  title: string;
  /** The preview is still reading another paper. */
  disabled: boolean;
}) {
  const shell = useShell();
  const id = item.literature.literature_id;
  const list = useAttachments(id, item.has_children === true);
  const text = list.data
    ? attachmentCountText(attachmentCounts(list.data))
    : null;
  if (!text || item.has_children !== true) return null;
  return (
    <p className="bibliography-attachments">
      <Button
        variant="text"
        size="compact"
        isDisabled={disabled}
        onPress={() => openAttachmentsTab(shell.openPaper, { id, title })}
      >
        {text}
      </Button>
    </p>
  );
}
