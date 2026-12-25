import type {
  IntakeBatchItem,
  IntakeBatchSummary,
  IntakeBatchSummaryPage,
  IntakeItemResult,
  LibrarySearchPage,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { normalizeRecognitionTitle } from "../../literature/import-clues.js";
import { lookupLines } from "../../literature/lookup-adapter.js";
import { similarity } from "../../proofread/sequence.js";
import { clip, lines, paperLines, type AgentHost } from "../agent-tool.js";
import { foldersOf } from "../find/names.js";
import { quote } from "../folders.js";
import { papersHere } from "../papers.js";
import { args, named, quoted, said, type Answer } from "../read/voice.js";
import { kinds, listRows, reasonWords, type Row, type Why } from "./words.js";

/** A larger import is told by its counts and its first records. */
const READ = 5_000;
const MISSED = "lookup-unrecognized";
const NOT_ADDED: Why = [
  "标识和库里已有的对不上，没有加",
  "请使用者在网页上看这一条",
];
/** There was no source to ask, which says nothing of how a line is written. */
const UNASKED: Why = ["没有可查的书目来源，没有去查"];
/** Formats whose entries are cited by a key. */
const KEYED = ["bibtex", "biblatex", "csl-json"];
const STATES: Readonly<Record<string, string>> = {
  running: "正在加进文献库",
  completed: "已完成",
  partial: "已完成，有的没有加",
  failed: "已结束，一篇也没有加",
  interrupted: "中断了",
  cancelled: "已取消",
  withdrawn: "已撤回",
};
export const batchEnded = ({ state }: Pick<IntakeBatchSummary, "state">) =>
  ["finished", "cancelled", "withdrawn"].includes(state);
export const batchState = ({ state, result, request }: IntakeBatchSummary) =>
  STATES[state === "finished" ? (result ?? "completed") : state] ??
  (request.format === "lookup" ? "正在认是哪一篇" : "正在收内容、认是哪一篇");
const NAMES: Readonly<Record<string, string>> = {
  topic: "主题搜索",
  citation: "引用扩展",
  lookup: "按标识或标题加文献",
  file: "导入 PDF",
  pdf: "补交 PDF",
  "zotero-api": "从 Zotero 导入",
};
export function batchName(batch: IntakeBatchSummary): string {
  const { kind, renamed, label, request, source } = batch,
    what = NAMES[kind] ?? NAMES[request.format ?? ""] ?? "导入书目";
  return renamed || request.file_name || request.query || source?.library_id
    ? `${what}“${clip(named(request.query ?? label), 120)}”`
    : what;
}

const DAY = 86_400_000;
/**
 * Papers that surely were candidates until this import: it did not make them,
 * they are in the library since a moment while it went on, and no other import
 * of that time had to do with them.
 */
async function cameIn(q: QueryApplication, batch: IntakeBatchSummary) {
  const { batch_id: id, created_at: began, finished_at } = batch,
    over = finished_at ?? new Date().toISOString(),
    came = new Set<string>(),
    { items, next_cursor: older } = (await q.query!.intakeBatchSummaries({
      operation: "list-summary",
      request: { limit: 100, cursor: null },
    })) as IntakeBatchSummaryPage,
    others = items.filter(
      (b) =>
        b.kind === "import" &&
        b.batch_id !== id &&
        b.created_at <= over &&
        (b.finished_at ?? over) >= began,
    );
  // One of a whole day may lie further back than was looked.
  if (older && Date.parse(items.at(-1)!.created_at) > Date.parse(began) - DAY)
    return came;
  for (const [ids, tell] of [
    [[id], (paper: string) => came.add(paper)],
    [others.map((b) => b.batch_id), (paper: string) => came.delete(paper)],
  ] as const) {
    let cursor: string | null = ids.length ? "" : null;
    while (cursor !== null) {
      const page: LibrarySearchPage = await q.query!.search({
        query: { intake_batch_ids: ids, collection_scope: "collected" },
        ...{ sort: "collected-desc", limit: 200, ...(cursor && { cursor }) },
      });
      const now = page.items.filter((i) => (i.collected_at ?? "") >= began);
      for (const { literature, collected_at: at } of now)
        if (at! <= over) tell(literature.literature_id);
      cursor = now.length < page.items.length ? null : page.next_cursor;
    }
  }
  return came;
}
/** What telling of one line takes. */
interface Known {
  readonly why: (r: IntakeItemResult) => Why;
  readonly label: (r: IntakeItemResult) => string;
  readonly more: (r: IntakeItemResult) => IntakeBatchItem | undefined;
  readonly papers: Awaited<ReturnType<typeof papersHere>>;
  /** For each paper, the first of the lines that came to it. */
  readonly first: ReadonlyMap<string, IntakeItemResult>;
  /** Papers that surely were candidates until this import. */
  readonly came: ReadonlySet<string>;
}
const byTitle = ({ line }: IntakeItemResult) =>
  !!line && lookupLines(line.text)[0]?.kind === "title";
/** What a person should look at, in the order it is told in. */
const DOUBTS = {
  title: "按标题认的，和写的不完全一样",
  other: "按标识认的，题名和写的不一样",
  like: "可能和库里另一篇重复",
} as const;
/** What is not certain about a line that did come to a paper. */
function doubtOf(
  r: IntakeItemResult,
  { more, papers }: Pick<Known, "more" | "papers">,
): keyof typeof DOUBTS | undefined {
  const line = r.line?.text,
    { title, possible_duplicates: like } = more(r) ?? {},
    found = normalizeRecognitionTitle(
      papers.get(r.literature_id ?? "")?.literature.metadata.title ?? "",
    ),
    written = normalizeRecognitionTitle(
      (byTitle(r) ? line : !line && title) || "",
    );
  if (like?.length) return "like";
  if (!written || !found || written === found) return undefined;
  if (byTitle(r)) return "title";
  // A subtitle, or a formula written otherwise, is still the same title.
  return written.includes(found) ||
    found.includes(written) ||
    similarity(written, found) >= 0.7
    ? undefined
    : "other";
}
/** One line or record, and what became of it. */
function rowOf(r: IntakeItemResult, known: Known): Row {
  const { why, label, more, papers, first, came } = known,
    { title, file_name, possible_duplicates: like } = more(r) ?? {},
    shown = clip(quoted(r.line?.text || file_name || title || ""), 300);
  if (!r.literature_id)
    return {
      said: `${label(r)}，没有加：${why(r)[0]}${r.candidates?.length ? "，有：" : "。"}`,
      text: lines([
        ...(r.candidates ?? []).map(
          (c) =>
            `- ${named([c.title, c.first_author, c.publication_year, ...c.identifiers.map((i) => `${i.namespace} ${i.value}`)].filter(Boolean).join(" · "))}`,
        ),
        shown &&
          `${r.candidates?.length ? `${said("写的是：")}\n` : ""}${shown}`,
      ]),
    };
  const paper = papers.get(r.literature_id),
    same = first.get(r.literature_id)!,
    doubt = doubtOf(r, known);
  return {
    said: `${label(r)}，${
      same !== r
        ? `和${label(same)}是同一篇`
        : r.disposition === "created"
          ? "新加入"
          : r.disposition === "restored"
            ? "从“最近删除”或撤回的里面恢复"
            : came.has(r.literature_id)
              ? "原来在文献池里，现在加入了文献库"
              : "本来就在库里"
    }：id ${r.literature_id}${[
      !doubt && byTitle(r) && "。是按标题认的",
      doubt &&
        `。${DOUBTS[doubt]}${doubt === "like" ? `（id ${like![0]!.literature_id}）` : ""}，先核对`,
      paper?.needs_metadata && "。书目还没有认出来",
      !paper && "。现在已经不在库里了",
    ]
      .filter(Boolean)
      .join("")}`,
    text: lines([
      paper && paperLines(paper),
      doubt && doubt !== "like" && `${said("写的是：")}\n${shown}`,
    ]),
  };
}

/** Entries of different papers under one key: kept here, but not to cite from. */
function sharedKeys(taken: readonly IntakeItemResult[]): readonly string[] {
  const keys = new Map<string, Map<string, IntakeItemResult>>();
  for (const r of taken) {
    // A key that was used before has been given an end of its own.
    const key = r.external_id.replace(`#${r.sequence}:${r.record_index}`, ""),
      papers = keys.get(key) ?? keys.set(key, new Map()).get(key)!;
    if (!papers.has(r.literature_id!)) papers.set(r.literature_id!, r);
  }
  return [...keys]
    .filter(([, papers]) => papers.size > 1)
    .slice(0, 20)
    .map(([key, papers]) => {
      const all = [...papers.values()],
        rows = all.slice(0, 20).map((r) => r.record_index + 1);
      return `第 ${rows.join("、")} 条${all.length > 20 ? `等 ${all.length} 条` : ""}是不同的文献，引用键都是“${clip(named(key), 80)}”：${all.every((r) => r.disposition === "created") ? "都加了" : "都在库里"}；这个文件直接拿去写论文会冲突。`;
    });
}

/** What became of one import, line by line, those not added first. */
export async function batchAnswer(
  q: QueryApplication,
  host: AgentHost,
  signal: AbortSignal,
  id: string,
  from: number,
  limit: number,
): Promise<Answer> {
  const results: IntakeItemResult[] = [];
  let report,
    cursor: string | null = null;
  do {
    signal.throwIfAborted();
    report = await q.importSessions!.report(id, cursor, 200);
    results.push(...report.items);
    cursor = report.next_cursor;
  } while (cursor && results.length < READ);
  const { batch, summary } = report,
    { counts, request, progress } = batch,
    sessions = host.maintenance
      ? (await host.application()).importSessions
      : undefined,
    items = (await sessions?.items(id, null, READ))?.items ?? [],
    itemOf = new Map(
      items.map((i) => [
        i.origin === "data" ? `${i.sequence}:${i.record_index}` : i.item_id,
        i,
      ]),
    ),
    unit = request.format === "lookup" ? "行" : "条",
    ended = batchEnded(batch),
    // What is still going on is looked at again, and then as a whole.
    most = ended ? limit : Math.min(limit, 20),
    papers = await papersHere(
      q,
      results.flatMap((r) => r.literature_id ?? []),
    ),
    taken = results.filter((r) => r.literature_id),
    first = new Map(
      taken.map((r) => [r.literature_id as string, r] as const).reverse(),
    ),
    had = counts.matched + counts.enriched,
    came = had ? await cameIn(q, batch) : new Set<string>(),
    sourceless = sessions?.fileItems.recognition.sourcesConfigured() === false,
    known: Known = {
      ...{ papers, first, came },
      why: ({ reason }) =>
        sourceless && reason === MISSED
          ? UNASKED
          : reasonWords(reason ?? "", "", NOT_ADDED),
      label: (r) => `第 ${r.line?.number ?? r.record_index + 1} ${unit}`,
      more: (r) =>
        itemOf.get(`${r.sequence}:${r.record_index}`) ??
        itemOf.get(r.external_id),
    },
    refused = results.filter((r) => !r.literature_id),
    missed = refused.filter((r) => r.reason === MISSED).length,
    unsure = new Map(
      taken.flatMap((r) => {
        const doubt = doubtOf(r, known);
        return doubt ? [[r, doubt] as const] : [];
      }),
    ),
    turned = [...first].filter(
      ([paper, { disposition }]) =>
        came.has(paper) && /matched|enriched/u.test(disposition),
    ).length,
    all = [
      ...refused,
      ...unsure.keys(),
      ...taken.filter((r) => !unsure.has(r)),
    ],
    undone = (progress?.total_items ?? items.length) - results.length,
    places = batch.folder_ids.length ? await foldersOf(q, signal) : [],
    lost =
      summary.excluded.find((e) => e.kind === "intake-folder-target-missing")
        ?.count ?? 0,
    seen = items.filter((i) => i.lookup && i.lookup.outcome !== "pending"),
    head = lines([
      sourceless &&
        missed > 0 &&
        `没有可查的书目来源，有 ${missed} ${unit}没有去查，不说明写错了。`,
      `${batchName(batch)}：${batchState(batch)}。任务编号 ${id}。`,
      !ended &&
        (progress
          ? `做了 ${progress.processed_items}/${progress.total_items} ${unit}${progress.files.pending ? `，还差 ${progress.files.pending} 个文件没有交上来` : ""}。`
          : seen.length > 0 && `认过 ${seen.length}/${items.length} 行。`),
      batch.state === "cancelled" &&
        (undone > 0
          ? `取消时还有 ${undone} ${unit}没有处理。`
          : !results.length && "取消时一条都还没有处理。"),
      counts.hits + refused.length > 0 &&
        `${[
          counts.created && `新加入 ${counts.created} 篇`,
          had &&
            `本来就有 ${had} 篇${turned ? `（其中 ${turned} 篇原来在文献池里，现在加入了文献库）` : ""}`,
          counts.restored && `恢复 ${counts.restored} 篇`,
          refused.length && `没有加 ${refused.length} ${unit}`,
        ]
          .filter(Boolean)
          .join("，")}。`,
      ...kinds(
        refused.map((r) => known.why(r).filter(Boolean).join("。")),
        (n, words) => `- ${n} ${unit}：${words}。`,
      ),
      unsure.size > 0 &&
        `有 ${unsure.size} ${unit}不能当作确定，请使用者核对：`,
      ...kinds(
        [...unsure.values()].map((doubt) => DOUBTS[doubt]),
        (n, words) => `- ${n} ${unit}：${words}。`,
      ),
      ...batch.folder_ids.map((folder) => {
        const place = places.find((f) => f.folder_id === folder);
        return (
          counts.hits > 0 &&
          (place && !lost
            ? `加进来的和本来就有的都放进了文件夹${quote(place.path)}。`
            : `有 ${lost || counts.hits} 篇没有放进文件夹：它已经被删掉了。`)
        );
      }),
      ...(KEYED.includes(request.format ?? "") ? sharedKeys(taken) : []),
      results.length >= READ && `太多了，只看了前 ${READ} ${unit}。`,
    ]),
    { body, end } = listRows(
      all.slice(from, from + Math.min(most, 200)).map((r) => rowOf(r, known)),
      head,
    ),
    left = all.length - from - end;
  return {
    head,
    body,
    next: lines([
      missed > 0 &&
        (sourceless
          ? "请使用者在网页“设置 → 文献来源与 PDF”里配置书目来源，再加一次；或者用 file_text 给 BibTeX、RIS 文件的全文。"
          : !counts.hits &&
            missed > 1 &&
            "一篇都没有查到，也可能是书目来源这次没有连上，过一会儿再加一次。"),
      left > 0 &&
        `还有 ${left} ${unit}没有列出，接着看：jobs，${args({ job: id, more: String(from + end) })}`,
      ended
        ? counts.hits > 0 && "看某一篇：read 写它的 id。"
        : `还没有做完，过一会儿再看：jobs，${args({ job: id })}。不要重新加一次。${host.sharedView ? "" : "中途断开 MCP 它会停下，启动网页服务后会接着做。"}`,
    ]),
  };
}
