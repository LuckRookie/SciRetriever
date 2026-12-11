import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { IntakeBatch, IntakeBatchItem } from "@sciretriever/contracts";
import {
  Button,
  DataTable,
  Definition,
  Definitions,
  ErrorNotice,
  ExpandRow,
  FoldList,
  Menu,
  Rows,
  TextField,
} from "../../components/index.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import type { ApiClient } from "../../data/api.js";
import { navigate } from "../../data/url.js";
import {
  batchSource,
  candidateText,
  DISPOSITIONS,
  excludedName,
  FILE_STATES,
  FILE_USES,
  fullTextLine,
  initiator,
  intakeRoute as route,
  isActive,
  matchFile,
  PHASES,
  readBatch,
  readFile,
  readItem,
  readRecognition,
  readResult,
  readSummary,
  ruledKind,
  sha256,
  type BatchAttachments,
  type BatchFile,
  type BatchSummary,
} from "../../data/imports.js";
import {
  readIntakeBatch,
  renameIntakeBatch,
} from "../../data/intake-batches.js";
import { lookupItems, lookupParts } from "../../data/intake-lookup.js";
import {
  failedLine,
  fileSender,
  retrying,
  sendEach,
} from "../../data/intake-upload.js";
import { emptyQuery } from "../../data/library.js";
import { openBatch } from "../library/Folders.js";
import { AcquireDialog } from "../library/AcquireDialog.js";
import { errorMessage, intakeStrings, shortTime } from "../../strings.js";
import { BatchBadge, Counts, MergedLine, PartsBar } from "./batch-parts.js";
import { skippedByBatch } from "../../data/intake-drop.js";
import { ParseDialog } from "./ParseDialog.js";
import { LookupCounts, LookupLines, LookupReport } from "./LookupBatch.js";
import {
  WithdrawalReport,
  WithdrawDialog,
  Withdrawn,
  withdrawalReports,
} from "./Withdrawal.js";

/**
 * “批注” of a `zotero-api` batch (literature materials 6.4.13): how many will
 * be imported (a preview) or were (a report, with those still waiting for
 * their file), and each reason one was not, as a sentence.
 */
function Annotations({
  detail,
  report,
}: {
  detail: NonNullable<BatchSummary["annotations"]["detail"]>;
  report: boolean;
}) {
  const s = intakeStrings,
    waiting = detail.importable - detail.imported;
  const line = (name: string, value: number) => (
    <span>
      {name} <b>{value.toLocaleString()}</b> {s.annotationsUnit}
    </span>
  );
  return (
    <>
      <span className="intake-counts" aria-label="批注计数">
        {report
          ? line(s.annotationsImported, detail.imported)
          : line(s.annotationsImportable, detail.importable)}
        {report && waiting > 0 ? line(s.annotationsWaiting, waiting) : null}
      </span>
      {detail.reasons.length ? (
        <p className="intake-unread-note">{s.annotationsSkipped}：</p>
      ) : null}
      {detail.reasons.length ? (
        <ul
          className="intake-annotation-reasons"
          aria-label={s.annotationsSkipped}
        >
          {detail.reasons.map(([reason, value]) => (
            <li key={reason}>
              {s.annotationReasons[reason]}：<b>{value.toLocaleString()}</b>{" "}
              {s.annotationsUnit}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

const batchKey = (id: string) => ["library", "intake-batches", "page", id];
/** PDF folders chosen on this page, kept until the page is reloaded. */
const folders = new Map<string, File[]>();

async function pages<T>(
  read: (cursor: string | null) => Promise<{ items: T[]; next: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  do {
    const page = await read(cursor);
    all.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return all;
}
const next = (value: Record<string, unknown>) =>
  typeof value.next_cursor === "string" ? value.next_cursor : null;
const filesOf = (
  api: ApiClient,
  id: string,
  pending: boolean,
  signal?: AbortSignal,
) =>
  pages(async (cursor) => {
    const page = await api.call(
      route(id, "files"),
      { cursor, limit: 200, pending },
      signal,
    );
    return {
      items: (Array.isArray(page.items) ? page.items : []).map(readFile),
      next: next(page),
    };
  });
/** Pages of items read for the fixed-rule parts; a batch can hold 50,000. */
const RULED_PAGES = 5;
interface Ruled {
  duplicates: IntakeBatchItem[];
  candidates: IntakeBatchItem[];
  unpaired: IntakeBatchItem[];
  /** Not every item was read: the parts list the first ones. */
  partial: boolean;
}
/**
 * The items taken by a fixed rule (page specs “批次页” 4): unpaired files
 * by their own filter, possible duplicates and files with several possible
 * works from the first pages of items.
 */
async function ruledItems(
  api: ApiClient,
  id: string,
  signal?: AbortSignal,
): Promise<Ruled> {
  const read = async (cursor: string | null, needs: "unpaired" | null) => {
    const page = await api.call(
      route(id, "items"),
      { cursor, limit: 200, needs },
      signal,
    );
    return {
      items: (Array.isArray(page.items) ? page.items : []).map(readItem),
      next: next(page),
    };
  };
  const ruled: Ruled = {
    duplicates: [],
    candidates: [],
    unpaired: [],
    partial: false,
  };
  let cursor: string | null = null;
  for (let page = 0; page < RULED_PAGES; page++) {
    const { items, next: after } = await read(cursor, null);
    for (const item of items) {
      const kind = ruledKind(item);
      if (kind === "duplicate") ruled.duplicates.push(item);
      else if (kind === "candidate") ruled.candidates.push(item);
    }
    cursor = after;
    if (!cursor) break;
  }
  ruled.partial = cursor !== null;
  cursor = null;
  for (let page = 0; page < RULED_PAGES; page++) {
    const { items, next: after } = await read(cursor, "unpaired");
    ruled.unpaired.push(...items);
    cursor = after;
    if (!cursor) break;
  }
  if (cursor) ruled.partial = true;
  return ruled;
}

interface Upload {
  done: number;
  /** The files being sent now, by name. */
  current: string[];
  unmatched: BatchFile[];
  error: string | null;
  running: boolean;
}
/**
 * Works through the service's list of files still owed: uploads the ones
 * without a PDF in the library, reports only the hash for the rest, a few at
 * a time. The list is read again until bibliography intake is complete, so a
 * reload continues where it stopped and nothing already received is sent
 * twice. A file still refused after its retries is left for this run and
 * counted in the error; the others go on.
 */
function useUploader(api: ApiClient, id: string, onChange: () => void) {
  const [upload, setUpload] = useState<Upload | null>(null);
  const running = useRef(false);
  const start = async (folder: File[]) => {
    if (running.current) return;
    running.current = true;
    const tried = new Set<string>(),
      unmatched = new Map<string, BatchFile>(),
      sending = new Map<string, string>(),
      failed: { error: unknown }[] = [];
    let done = 0;
    const report = (patch: Partial<Upload>) =>
      setUpload((current) => ({
        done,
        current: [],
        unmatched: [...unmatched.values()],
        error: null,
        running: true,
        ...current,
        ...patch,
      }));
    report({ done, running: true, error: null });
    // Each attempt at one file; the hash is read once, a retry sends it again.
    const sender = (wanted: BatchFile, file: File) => {
      const path = `${route(id, "files")}/${encodeURIComponent(wanted.file_id)}`;
      let hash: Promise<string> | null = null;
      return fileSender(wanted.action, {
        bytes: () => api.send(`${path}/bytes`, file),
        hash: async () =>
          api.call(`${path}/hash`, { sha256: await (hash ??= sha256(file)) }),
        owed: async () =>
          (await filesOf(api, id, true)).find(
            (entry) => entry.file_id === wanted.file_id,
          ) ?? null,
      });
    };
    type Owed = readonly [BatchFile, File, () => Promise<void>];
    const send = ([, , attempt]: Owed) => attempt();
    try {
      for (;;) {
        let progressed = false;
        const owed: Owed[] = [];
        for (const wanted of await retrying(() => filesOf(api, id, true))) {
          if (tried.has(wanted.file_id)) continue;
          tried.add(wanted.file_id);
          const file = matchFile(folder, wanted);
          if (!file) {
            unmatched.set(wanted.file_id, wanted);
            report({ unmatched: [...unmatched.values()] });
            continue;
          }
          owed.push([wanted, file, sender(wanted, file)]);
        }
        const refused = await sendEach(owed, send, {
          started: ([wanted]) => {
            sending.set(wanted.file_id, wanted.file_name);
            report({ current: [...sending.values()] });
          },
          ended: ([wanted], received) => {
            sending.delete(wanted.file_id);
            if (received) {
              done += 1;
              progressed = true;
              onChange();
            }
            report({ done, current: [...sending.values()] });
          },
        });
        failed.push(...refused);
        const batch = readBatch(
          (await retrying(() => api.call(route(id, "status"), {}))).batch,
        );
        if (!isActive(batch)) break;
        if (batch.progress?.phase !== "metadata" && !progressed) break;
        if (!progressed) await new Promise((r) => setTimeout(r, 2000));
      }
      report({ running: false, current: [], error: failedLine(failed) });
    } catch (error) {
      report({
        running: false,
        current: [],
        error: errorMessage(error) + (failedLine(failed) ?? ""),
      });
    } finally {
      running.current = false;
      onChange();
    }
  };
  return { upload, start };
}

function FolderPicker({ onPick }: { onPick: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Folder selection is a non-standard attribute React does not type.
    input.current?.setAttribute("webkitdirectory", "");
  }, []);
  // The site's own button opens the folder chooser; no native “Choose Files”.
  return (
    <span className="ui-file-picker">
      <input
        ref={input}
        className="ui-visually-hidden"
        type="file"
        multiple
        tabIndex={-1}
        aria-label="选择文件夹"
        onChange={(event) =>
          onPick(
            [...(event.target.files ?? [])].filter((file) =>
              file.name.toLowerCase().endsWith(".pdf"),
            ),
          )
        }
      />
      <Button onPress={() => input.current?.click()}>选择文件夹</Button>
    </span>
  );
}

/**
 * “已按文件夹层级归入 n 篇，新建 c 个文件夹，沿用 r 个已有文件夹”, the
 * last two clauses only when not 0, when the batch built the
 * folders' layout and placed papers (technical 03 6.4.18); nothing else.
 */
function layoutLine(layout: BatchSummary["path_folders"]) {
  if (!layout || layout.placed <= 0) return null;
  const n = (value: number) => value.toLocaleString();
  return (
    <p className="intake-batch-line">
      {`已按文件夹层级归入 ${n(layout.placed)} 篇${layout.created ? `，新建 ${n(layout.created)} 个文件夹` : ""}${layout.reused ? `，沿用 ${n(layout.reused)} 个已有文件夹` : ""}`}
    </p>
  );
}

/**
 * The record categories of page specs “批次页” 2, in their order, counted by
 * record: only the recognition's estimate. Once taken in, the batch's own
 * counts (`batchItems`, by paper, as the batch records say them) are shown.
 */
const recordItems = (s: BatchSummary) =>
  [
    ["新增", s.records.created],
    ["已在库", s.records.matched + s.records.enriched],
    ["恢复", s.records.restored],
    ["冲突", s.records.conflicts],
    ["疑似重复", s.records.possible_duplicates],
    ["书目不全", s.records.needs_metadata],
    ["未入库", s.records.rejected],
  ] as const;
/**
 * The same categories from the batch: by paper, as the batch records count
 * them (page specs “批次页” 2), from the time papers are taken in.
 */
const batchItems = (c: IntakeBatch["counts"]) =>
  [
    ["新增", c.created],
    ["已在库", c.matched + c.enriched],
    ["恢复", c.restored],
    ["冲突", c.conflicts],
    ["疑似重复", c.possible_duplicates],
    ["书目不全", c.needs_metadata],
    ["未入库", c.rejected],
  ] as const;
/**
 * Records taken in beyond the papers they became: the source's records of
 * one paper (a Zotero library's duplicate entries), merged on the way in.
 */
const mergedRecords = (s: BatchSummary, c: IntakeBatch["counts"]) => {
  const taken = (
    n: Pick<
      IntakeBatch["counts"],
      "created" | "enriched" | "matched" | "restored"
    >,
  ) => n.created + n.enriched + n.matched + n.restored;
  return Math.max(0, taken(s.records) - taken(c));
};

/** An item by the name it came with: its title, else its file. */
const itemName = (item: IntakeBatchItem) =>
  item.title ?? item.file_name ?? item.external_id ?? "无标题";
const fileName = (item: IntakeBatchItem) =>
  item.file_name ?? item.title ?? "未命名文件";

/**
 * One fixed-rule part (page specs “批次页” 4): a small heading with the
 * count and what was done, then each item and what it was set beside; no
 * buttons to decide anything.
 */
/** The files still owed: not sent, or (before ADR 0080) in conflict. */
const owedFiles = (files: readonly BatchFile[] | undefined) =>
  (files ?? []).filter(
    (file) => file.status === "conflict" || file.status === "pending",
  );
/**
 * A list under its heading and count (page specs “批次页” 4): “与主 PDF
 * 不同，已作为附件保存 n”, “未上传的文件 n”, “本地改过、未随 Zotero 更新 n
 * 条”; nothing when there is none.
 */
function ListedPart({
  label,
  count,
  unit = "",
  rows,
}: {
  label: string;
  count: number;
  unit?: string;
  rows: readonly { key: string; name: string; side: string }[];
}) {
  const n = Math.max(count, rows.length);
  if (!n) return null;
  return (
    <div className="intake-ruled" role="group" aria-label={label}>
      <div className="intake-ruled-head">
        <h4>
          {label} {n.toLocaleString()}
          {unit ? ` ${unit}` : ""}
        </h4>
      </div>
      {rows.length ? (
        <ul>
          {rows.map((row) => (
            <li key={row.key} className="intake-ruled-item">
              <span className="intake-ruled-name">{row.name}</span>
              {row.side ? (
                <span className="intake-ruled-side">{row.side}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
/**
 * What the batch hung on papers (page specs “批次页” 4): “已作为附件保存 n”
 * (files, not counting those above), “已导入笔记 n”, “已添加链接 n”; and, on
 * importing a Zotero library again, the notes edited here and the items
 * removed here, each left as they are. A part at 0 is not written.
 */
function AttachmentResults({ value }: { value: BatchAttachments }) {
  return (
    <>
      {value.files + value.notes + value.links ? (
        <p className="intake-batch-line">
          <Counts
            label="附件的结果"
            items={[
              ["已作为附件保存", value.files],
              ["已导入笔记", value.notes],
              ["已添加链接", value.links],
            ]}
          />
        </p>
      ) : null}
      <ListedPart
        label="本地改过、未随 Zotero 更新"
        unit="条"
        count={value.notes_kept_local}
        rows={value.kept.map((note, index) => ({
          key: `${index}`,
          name: note.note ?? "无标题笔记",
          side: note.title ? `《${note.title}》` : "",
        }))}
      />
      {value.removed_not_restored ? (
        <p className="intake-batch-line">
          已移除、未再加回 {value.removed_not_restored.toLocaleString()} 个
        </p>
      ) : null}
      {/* Page specs “批次页” 2: notes over 200,000 characters, one by one. */}
      <ListedPart
        label="笔记过长，未导入"
        unit="条"
        count={value.tooLong.length}
        rows={value.tooLong.map((note, index) => ({
          key: `${index}:${note.external_id}`,
          name: note.preview || "无标题笔记",
          side: "",
        }))}
      />
    </>
  );
}
function RuledPart({
  label,
  done,
  count,
  items,
  name,
  side,
  action,
}: {
  label: string;
  done: string;
  count: number;
  items: readonly IntakeBatchItem[];
  name: (item: IntakeBatchItem) => string;
  side?: (item: IntakeBatchItem) => string;
  action?: ReactNode;
}) {
  if (!count && !items.length) return null;
  return (
    <div className="intake-ruled" role="group" aria-label={label}>
      <div className="intake-ruled-head">
        <h4>
          {label} {Math.max(count, items.length).toLocaleString()} · {done}
        </h4>
        {action}
      </div>
      {items.length ? (
        <ul>
          {items.map((item) => (
            <li key={item.item_id} className="intake-ruled-item">
              <span className="intake-ruled-name">{name(item)}</span>
              {side ? (
                <span className="intake-ruled-side">{side(item)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * One batch (page specs “批次页”): header, counts, progress, the report with
 * the items taken by a fixed rule, and what can follow. A batch runs to its
 * end once started (ADR 0079): no confirmation, nothing to decide. Everything
 * shown comes from the service, so a reload shows the same; nothing
 * networked or paid starts unless its button is pressed.
 */
export function BatchPage({ id }: { id: string }) {
  const api = useApi(),
    queries = useQueryClient();
  const status = useQuery({
    queryKey: batchKey(id),
    queryFn: ({ signal }) => readIntakeBatch(api, id, signal),
    refetchInterval: (query) =>
      pacedInterval(
        query,
        query.state.data && !isActive(query.state.data) ? false : 3000,
      ),
  });
  const batch = status.data;
  // The service takes a batch in by itself (ADR 0079): once this page sees
  // it ended — on the way or already on the first read — the library and
  // folder counts are read again, once.
  const wasActive = useRef<boolean | null>(null);
  useEffect(() => {
    if (!batch) return;
    const active = isActive(batch);
    if (wasActive.current !== false && !active)
      invalidateLibraryContents(queries);
    wasActive.current = active;
  }, [batch, queries]);
  const imported = batch?.kind === "import";
  // Named lines (page specs “找文献 · 指定文献”) show line by line.
  const named = imported && batch?.request.format === "lookup";
  // Still collecting: files being sent, or papers being recognized.
  const collecting =
    batch?.state === "collecting" || batch?.state === "awaiting-confirmation";
  // Recognition started (the one preview was asked): read only from here on.
  // A file batch tells it; named lines are asked once with their data.
  const fileRecognition = batch?.recognition?.state ?? null;
  const started =
    named ||
    fileRecognition === "running" ||
    fileRecognition === "done" ||
    fileRecognition === "cancelled";
  const preview = useQuery({
    queryKey: [...batchKey(id), "preview"],
    queryFn: async ({ signal }) => {
      const value = await api.call(route(id, "preview"), {}, signal);
      return {
        summary: readSummary(value.summary),
        recognition: readRecognition(value.recognition),
      };
    },
    enabled: imported && collecting && started,
    // Recognition goes on in the service; its progress is read until the
    // batch is taken in.
    refetchInterval: (query) => pacedInterval(query, collecting ? 3000 : false),
  });
  const ended = !!batch && !collecting;
  const report = useQuery({
    queryKey: [...batchKey(id), "report", batch?.state],
    queryFn: async ({ signal }) => {
      const value = await api.call(route(id, "report"), { limit: 200 }, signal);
      return {
        summary: readSummary(value.summary),
        items: (Array.isArray(value.items) ? value.items : []).map(readResult),
        more: typeof value.next_cursor === "string",
      };
    },
    enabled: imported && ended && batch?.state !== "withdrawn",
    refetchInterval: (query) =>
      pacedInterval(query, batch && isActive(batch) ? 3000 : false),
  });
  const files = useQuery({
    queryKey: [...batchKey(id), "files"],
    queryFn: ({ signal }) => filesOf(api, id, false, signal),
    enabled:
      imported &&
      !!batch &&
      (batch.state === "finished" || batch.state === "cancelled"),
  });
  // The items taken by a fixed rule, read once the batch is taken in and
  // only when the counts say there are some.
  const records = report.data?.summary.records;
  const ruledWanted =
    imported &&
    !named &&
    ended &&
    batch?.state !== "withdrawn" &&
    !!report.data &&
    (records!.possible_duplicates > 0 ||
      records!.needs_metadata > 0 ||
      report.data.summary.files.unpaired > 0);
  const ruled = useQuery({
    queryKey: [...batchKey(id), "ruled", batch?.state],
    queryFn: ({ signal }) => ruledItems(api, id, signal),
    enabled: ruledWanted,
    placeholderData: keepPreviousData,
  });
  // Every line of a lookup batch while it is recognized, read after each preview.
  const lines = useQuery({
    queryKey: [...batchKey(id), "lines", preview.dataUpdatedAt],
    queryFn: ({ signal }) => lookupItems(api, id, signal),
    enabled: named && collecting && !!preview.data,
    placeholderData: keepPreviousData,
  });
  const refresh = () =>
    void queries.invalidateQueries({ queryKey: batchKey(id) });
  const action = useMutation({
    mutationFn: (name: "cancel" | "finish" | "preview") =>
      api.call(route(id, name), {}),
    onSettled: () => {
      refresh();
      void queries.invalidateQueries({ queryKey: ["library"] });
    },
  });
  const [editing, setEditing] = useState(false),
    [name, setName] = useState("");
  const rename = useMutation({
    mutationFn: (label: string | null) => renameIntakeBatch(api, id, label),
    onSuccess: () => {
      setEditing(false);
      void queries.invalidateQueries({
        queryKey: ["library", "intake-batches"],
      });
    },
  });
  const [acquire, setAcquire] = useState(false),
    [parse, setParse] = useState(false),
    [withdrawing, setWithdrawing] = useState(false),
    [skippedOpen, setSkippedOpen] = useState(false);
  const { upload, start } = useUploader(api, id, refresh);
  const folder = folders.get(id);
  useEffect(() => {
    if (batch?.state === "running" && folder && !upload) void start(folder);
  }, [batch?.state, folder, upload, start]);

  const back = (
    <Button variant="text" onPress={() => navigate({ session: null })}>
      返回找文献
    </Button>
  );
  if (status.isError)
    return (
      <section className="intake-batch">
        {back}
        <ErrorNotice
          message={errorMessage(status.error)}
          onRetry={() => void status.refetch()}
        />
      </section>
    );
  if (!batch)
    return (
      <section className="intake-batch">
        {back}
        <p role="status">正在读取批次…</p>
      </section>
    );
  const state = batch.state;
  const withdrawn = state === "withdrawn";
  const recognition = preview.data?.recognition;
  const recognizing = collecting && started && recognition?.state === "running";
  const summary = collecting ? preview.data?.summary : report.data?.summary;
  const actual = !collecting;
  const parts =
    named && collecting && lines.data ? lookupParts(lines.data) : null;
  const problems = (report.data?.items ?? []).filter(
    (item) =>
      item.disposition === "conflict" ||
      item.disposition === "rejected" ||
      item.disposition === "pending-decision",
  );
  const owed = owedFiles(files.data);
  const progress = batch.progress;
  const pending = progress?.files.pending ?? 0;
  const attachedNow = progress?.files.attached ?? 0;
  const attachments = report.data?.summary.attachments ?? null;
  // Files of a batch from before ADR 0080 may still read 冲突.
  const oldConflicts = owedFiles(files.data).some(
    (file) => file.status === "conflict",
  );
  const followUp =
    state === "running" || state === "finished" || state === "cancelled";
  // What the drop that made this batch skipped, while this page lives.
  const skipped = skippedByBatch.get(id) ?? null;
  // A withdrawal or restoration done on this page shows its report.
  const known = withdrawalReports.get(id);
  return (
    <section className="intake-batch" aria-label="批次">
      {back}
      <header className="intake-batch-header">
        <div className="intake-batch-title">
          {editing ? (
            <form
              className="intake-record-rename"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim()) rename.mutate(name.trim());
              }}
            >
              <TextField
                label="批次名称"
                value={name}
                onChange={setName}
                maxLength={120}
              />
              <Button type="submit" isPending={rename.isPending}>
                保存
              </Button>
              {batch.renamed ? (
                <Button
                  variant="text"
                  isDisabled={rename.isPending}
                  onPress={() => rename.mutate(null)}
                >
                  恢复默认名
                </Button>
              ) : null}
              <Button variant="text" onPress={() => setEditing(false)}>
                取消
              </Button>
            </form>
          ) : (
            <>
              <h2>{batch.label}</h2>
              {batch.kind !== "legacy" ? (
                <Button
                  variant="text"
                  size="compact"
                  aria-label={`改名：${batch.label}`}
                  onPress={() => {
                    setName(batch.label);
                    setEditing(true);
                  }}
                >
                  改名
                </Button>
              ) : null}
            </>
          )}
          <span className="intake-batch-state">
            <BatchBadge batch={batch} />
            <Menu
              label="更多"
              iconOnly
              items={[
                {
                  id: "library",
                  label: "在文献库查看",
                  onAction: () => openBatch(batch.batch_id),
                },
                // Only an ended batch can be withdrawn; a withdrawn one is
                // restored from the line at the top instead.
                ...(state === "withdrawn"
                  ? []
                  : [
                      {
                        id: "withdraw",
                        label: "撤回此批次",
                        ...(state === "finished" || state === "cancelled"
                          ? {}
                          : {
                              disabled: true,
                              description: "入库结束后可撤回",
                            }),
                        onAction: () => setWithdrawing(true),
                      },
                    ]),
              ]}
            />
          </span>
        </div>
        <p className="ui-description">
          {[
            `来源 ${batchSource(batch)}`,
            batch.kind === "legacy"
              ? "迁移前已有，无逐次记录"
              : initiator(batch),
            shortTime(batch.created_at),
          ].join(" · ")}
        </p>
        {rename.isError ? (
          <ErrorNotice message={errorMessage(rename.error)} />
        ) : null}
      </header>
      {withdrawn ? <Withdrawn batch={batch} /> : null}
      {!withdrawn && known?.kind === "restored" ? (
        <WithdrawalReport report={known.report} kind="restored" />
      ) : null}
      {skipped ? (
        <Rows label="跳过的文件">
          <ExpandRow
            plain
            name={skipped.summary}
            open={skippedOpen}
            onOpenChange={setSkippedOpen}
            body={
              <FoldList
                groups={skipped.groups}
                foot={skipped.foot}
                label={skipped.summary}
              />
            }
          />
        </Rows>
      ) : null}
      {action.isError ? (
        <ErrorNotice message={errorMessage(action.error)} />
      ) : null}

      <section className="intake-batch-part" aria-labelledby="batch-counts">
        <h3 id="batch-counts">
          {collecting && started
            ? "估计（入库时按当时的文献库重新判定）"
            : "计数"}
        </h3>
        {collecting && !started ? (
          <div className="intake-batch-line">
            <p>
              {batch.file_items
                ? `已上传 ${batch.file_items.toLocaleString()} 个文件，尚未开始识别。`
                : "尚无已上传的条目，或上传中途已停止。"}
            </p>
            {batch.initiated_by === "local:web" ? (
              <Button
                size="compact"
                isDisabled={action.isPending}
                onPress={() => action.mutate("preview")}
              >
                入库已上传的文件
              </Button>
            ) : null}
          </div>
        ) : !imported || withdrawn ? (
          <Counts items={batchItems(batch.counts)} label="书目计数" />
        ) : named && summary ? (
          <LookupCounts
            summary={summary}
            records={collecting ? null : batchItems(batch.counts)}
            merged={collecting ? 0 : mergedRecords(summary, batch.counts)}
          />
        ) : summary ? (
          <Definitions>
            <Definition term="书目">
              <Counts
                items={
                  collecting ? recordItems(summary) : batchItems(batch.counts)
                }
                keepZero
                label="书目计数"
              />
              {collecting ? null : (
                <MergedLine count={mergedRecords(summary, batch.counts)} />
              )}
            </Definition>
            <Definition term="文件">
              <Counts
                keepZero
                label="文件计数"
                items={
                  collecting
                    ? [
                        ["要上传", summary.files.upload],
                        ["只核对", summary.files.hash],
                      ]
                    : [
                        ["已上传", summary.files.uploaded],
                        ["已有", summary.files.existing],
                        // ADR 0080: a PDF that differs from the primary one
                        // is kept as an attachment; 冲突 stays only on
                        // batches from before.
                        ...(summary.files.attached
                          ? ([
                              ["已作为附件保存", summary.files.attached],
                            ] as const)
                          : []),
                        ...(summary.files.conflicts
                          ? ([["冲突", summary.files.conflicts]] as const)
                          : []),
                        [
                          isActive(batch) ? "待上传" : "未上传",
                          isActive(batch) ? pending : summary.files.missing,
                        ],
                      ]
                }
              />
            </Definition>
            {summary.attachments &&
            summary.attachments.files +
              summary.attachments.notes +
              summary.attachments.links >
              0 ? (
              <Definition term="附件">
                <Counts
                  label="附件计数"
                  items={[
                    ["文件", summary.attachments.files],
                    ["笔记", summary.attachments.notes],
                    ["链接", summary.attachments.links],
                  ]}
                />
              </Definition>
            ) : null}
            {summary.annotations.detail ? (
              <Definition term="批注">
                <Annotations
                  detail={summary.annotations.detail}
                  report={!collecting}
                />
              </Definition>
            ) : null}
            {summary.unread.total ? (
              <Definition term="未读出内容的 PDF">
                <Counts
                  label="未读出内容的 PDF 计数"
                  items={summary.unread.reasons}
                />
                <p className="intake-unread-note">
                  {`以上文件${collecting ? "将" : "已"}按文件名入库，标为“书目不全”。入库后可在文献库中选中相应文献，通过“更多 → 识别书目”重新识别；扫描件须解析全文后方可识别。`}
                </p>
              </Definition>
            ) : null}
            {summary.excluded.length ? (
              <Definition term="不导入的内容">
                <Counts
                  label="不导入的内容计数"
                  items={summary.excluded.map(
                    (item) => [excludedName(item.kind), item.count] as const,
                  )}
                />
              </Definition>
            ) : null}
          </Definitions>
        ) : (collecting ? preview : report).isError ? (
          <ErrorNotice
            message={errorMessage((collecting ? preview : report).error)}
            onRetry={() => void (collecting ? preview : report).refetch()}
          />
        ) : (
          <p role="status">正在读取…</p>
        )}
      </section>

      {recognizing || (state === "running" && imported) ? (
        <section className="intake-batch-part" aria-labelledby="batch-progress">
          <h3 id="batch-progress">进度</h3>
          {recognizing && recognition ? (
            <p className="intake-batch-line" role="status">
              正在识别 {recognition.recognized.toLocaleString()} /{" "}
              {recognition.total.toLocaleString()}
              {named ? " 行" : ""}，识别完成后即入库
            </p>
          ) : null}
          {state === "running" && progress ? (
            <>
              <p role="status">
                {PHASES[progress.phase]} · 已处理{" "}
                {progress.processed_items.toLocaleString()} /{" "}
                {progress.total_items.toLocaleString()}
              </p>
              <PartsBar
                total={
                  progress.files.uploaded +
                  progress.files.existing +
                  attachedNow +
                  progress.files.conflicts +
                  progress.files.pending
                }
                label={`文件：已上传 ${progress.files.uploaded}，已有 ${progress.files.existing}，已作为附件保存 ${attachedNow}${progress.files.conflicts ? `，冲突 ${progress.files.conflicts}` : ""}，待上传 ${pending}`}
                parts={[
                  {
                    part: "has",
                    tone: "done",
                    value: progress.files.uploaded,
                  },
                  {
                    part: "existing",
                    tone: "pdf",
                    value: progress.files.existing,
                  },
                  {
                    part: "attached",
                    tone: "other",
                    value: attachedNow,
                  },
                  {
                    part: "unavailable",
                    tone: "problem",
                    value: progress.files.conflicts,
                  },
                ]}
              />
              <Counts
                keepZero
                label="文件进度"
                items={[
                  ["已上传", progress.files.uploaded],
                  ["已有", progress.files.existing],
                  ["已作为附件保存", attachedNow],
                  ...(progress.files.conflicts
                    ? ([["冲突", progress.files.conflicts]] as const)
                    : []),
                  ["待上传", pending],
                ]}
              />
            </>
          ) : null}
          {state === "running" ? (
            <div className="intake-batch-upload">
              {upload ? (
                <p role="status">
                  {upload.running
                    ? upload.current.length
                      ? `正在上传 ${upload.current.length === 1 ? upload.current[0] : `${upload.current.length.toLocaleString()} 个文件`}（已完成 ${upload.done.toLocaleString()} 个）`
                      : `已完成 ${upload.done.toLocaleString()} 个文件，正在读取清单…`
                    : `本次已上传 ${upload.done.toLocaleString()} 个文件。`}
                </p>
              ) : null}
              {upload?.error ? (
                <ErrorNotice
                  message={upload.error}
                  retained="已上传的文件不会重复上传，重新选择文件夹即可继续。"
                />
              ) : null}
              {pending > 0 && !upload?.running ? (
                <FolderPicker
                  onPick={(picked) => {
                    folders.set(id, picked);
                    void start(picked);
                  }}
                />
              ) : null}
              {upload?.unmatched.length ? (
                <details>
                  <summary>
                    文件夹中未找到 {upload.unmatched.length.toLocaleString()}{" "}
                    个文件
                  </summary>
                  <ul>
                    {upload.unmatched.map((file) => (
                      <li key={file.file_id}>
                        {file.file_name}
                        {file.use ? (
                          <span className="intake-ruled-side">
                            {FILE_USES[file.use]}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {parts ? <LookupLines parts={parts} /> : null}

      {actual && !withdrawn ? (
        <section className="intake-batch-part" aria-labelledby="batch-report">
          <h3 id="batch-report">报告</h3>
          {layoutLine(report.data?.summary.path_folders ?? null)}
          <p className="intake-batch-line">{fullTextLine(batch.full_text)}</p>
          {named ? (
            <LookupReport items={report.data?.items ?? []} />
          ) : problems.length ? (
            <DataTable
              label="冲突与未入库"
              rows={problems}
              getRowId={(item) => `${item.sequence}:${item.record_index}`}
              columns={[
                {
                  id: "id",
                  header: "来源编号",
                  value: (item) => item.external_id || "—",
                },
                {
                  id: "result",
                  header: "结果",
                  value: (item) => DISPOSITIONS[item.disposition],
                },
                {
                  id: "reason",
                  header: "原因",
                  value: (item) => item.reason ?? "—",
                },
              ]}
            />
          ) : null}
          {report.data?.more ? (
            <p className="ui-description">只列出报告前 200 条中的问题。</p>
          ) : null}
          {!named && report.data ? (
            <>
              <RuledPart
                label="疑似重复"
                done="已作为新文献入库"
                count={report.data.summary.records.possible_duplicates}
                items={ruled.data?.duplicates ?? []}
                name={itemName}
                side={(item) =>
                  `文献库中：${item.possible_duplicates
                    .slice(0, 3)
                    .map(candidateText)
                    .join("；")}`
                }
                action={
                  <Button
                    variant="text"
                    size="compact"
                    onPress={() =>
                      navigate(
                        { view: "dups", literature: null, session: null },
                        { clearSource: true },
                      )
                    }
                  >
                    查看疑似重复
                  </Button>
                }
              />
              <RuledPart
                label="可能匹配"
                done="已按书目不全入库，可用“识别书目”重新识别"
                count={0}
                items={ruled.data?.candidates ?? []}
                name={fileName}
                side={(item) =>
                  `候选：${(item.recognition?.candidates ?? [])
                    .slice(0, 3)
                    .map(candidateText)
                    .join("；")}`
                }
              />
              <RuledPart
                label="未配对的文件"
                done="未入库"
                count={report.data.summary.files.unpaired}
                items={ruled.data?.unpaired ?? []}
                name={fileName}
              />
              {ruled.data?.partial ? (
                <p className="ui-description">
                  条目较多，此处仅列出前 {(RULED_PAGES * 200).toLocaleString()}{" "}
                  条。
                </p>
              ) : null}
            </>
          ) : null}
          {attachments ? (
            <ListedPart
              label="与主 PDF 不同，已作为附件保存"
              count={attachments.differs_from_primary}
              rows={attachments.differs.map((file, index) => ({
                key: `${index}:${file.file_name}`,
                name: file.file_name,
                side: file.title ? `《${file.title}》` : "",
              }))}
            />
          ) : null}
          {owed.length && !oldConflicts ? (
            <ListedPart
              label="未上传的文件"
              count={owed.length}
              rows={owed.map((file) => ({
                key: file.file_id,
                name: file.file_name,
                // Page specs “批次页” 2: each file says what it was for.
                side: [file.use ? FILE_USES[file.use] : null, file.reason]
                  .filter(Boolean)
                  .join(" · "),
              }))}
            />
          ) : null}
          {attachments ? <AttachmentResults value={attachments} /> : null}
          {owed.length && oldConflicts ? (
            <DataTable
              label="冲突与未上传的文件"
              rows={owed}
              getRowId={(file) => file.file_id}
              columns={[
                { id: "name", header: "文件", value: (file) => file.file_name },
                {
                  id: "state",
                  header: "结果",
                  value: (file) =>
                    file.status === "pending"
                      ? "未上传"
                      : FILE_STATES[file.status],
                },
                {
                  id: "reason",
                  header: "原因",
                  value: (file) => file.reason ?? "—",
                },
              ]}
            />
          ) : null}
        </section>
      ) : null}

      {followUp ? (
        <section className="intake-batch-part" aria-labelledby="batch-next">
          <h3 id="batch-next">后续操作</h3>
          <div className="intake-batch-next">
            <Button
              disabledReason={
                batch.estimates.acquire_pdf === 0
                  ? "本批次无待获取全文的文献"
                  : undefined
              }
              onPress={() => setAcquire(true)}
            >
              获取全文 {batch.estimates.acquire_pdf.toLocaleString()} 篇
            </Button>
            <Button
              disabledReason={
                batch.estimates.parse === 0 ? "本批次无待解析的 PDF" : undefined
              }
              onPress={() => setParse(true)}
            >
              解析并形成未校对的全文 {batch.estimates.parse.toLocaleString()} 篇
            </Button>
            <span className="ui-description">将联网，可能产生费用。</span>
          </div>
        </section>
      ) : null}

      <div className="intake-batch-actions">
        {state === "running" && imported ? (
          <Button
            isDisabled={action.isPending || !!upload?.running}
            confirm={{
              title: "结束入库",
              description: "尚未上传的文件记为未上传，并写入报告。",
              scope: batch.label,
              confirmLabel: "结束入库",
            }}
            onPress={async () => {
              await action.mutateAsync("finish");
            }}
          >
            结束入库
          </Button>
        ) : null}
        {isActive(batch) && imported ? (
          <Button
            variant="danger"
            isDisabled={action.isPending}
            confirm={{
              title: "取消此批次",
              description:
                state === "running"
                  ? "已入库的书目与 PDF 保留，其余不再入库。"
                  : "已上传的文件将删除，不会写入文献库。",
              scope: batch.label,
              confirmLabel: "取消此批次",
            }}
            onPress={async () => {
              await action.mutateAsync("cancel");
            }}
          >
            取消
          </Button>
        ) : null}
      </div>
      {acquire ? (
        <AcquireDialog
          scope={{
            kind: "query",
            query: { ...emptyQuery(), intake_batch_ids: [batch.batch_id] },
            sort: "intake-desc",
            label: `批次：${batch.label}`,
          }}
          onClose={() => setAcquire(false)}
        />
      ) : null}
      {parse ? (
        <ParseDialog batch={batch} onClose={() => setParse(false)} />
      ) : null}
      {withdrawing ? (
        <WithdrawDialog batch={batch} onClose={() => setWithdrawing(false)} />
      ) : null}
    </section>
  );
}
