import type {
  WritingAgentNote,
  WritingCompileStatus,
} from "@sciretriever/contracts";
import { ReadProblem, takeArguments } from "../agent-arguments.js";
import { clip, inWords, lines, type AgentWork } from "../agent-tool.js";
import { ago } from "../look/ago.js";
import { args, named, quoted, said, type Answer } from "../read/voice.js";
import { MANUSCRIPT_TOOL } from "./arguments.js";
import { citedIn, listCitations, referencesOf } from "./citations.js";
import {
  Desk,
  HOW_TO_OPEN,
  MANUSCRIPT_NOTICE,
  manuscriptLines,
  ROLE_NAMES,
} from "./desk.js";
import { Draft, linesOf, Run, sectionLine } from "./draft.js";
import { moreFrom, PAGE_BYTES, pageEnd, takeMore } from "./pages.js";

const FILES = 60;
const SECTIONS = 120;
const STATES: Readonly<Record<WritingAgentNote["state"], string>> = {
  open: "没处理",
  resolved: "已解决",
  accepted: "已采用",
  declined: "没有采用",
};

interface Asked {
  readonly manuscript?: string;
  readonly section?: string;
  readonly file?: string;
  readonly lines?: string;
  readonly part?: "citations" | "notes" | "problems";
  readonly all?: true;
  readonly note?: string;
  readonly more?: string;
}

async function listManuscripts(desk: Desk): Promise<Answer> {
  const { manuscripts, not_open } = await desk.list(),
    others = not_open
      ? `另有 ${not_open} 份没有对 Agent 打开，读不到。要打开，${HOW_TO_OPEN}`
      : "";
  if (!manuscripts.length)
    return {
      head:
        others.replace(/^另有/u, "使用者有") ||
        "使用者在这里还没有稿件。请他在网页的“写作”里新建或导入一份。",
    };
  return {
    head: `对 Agent 打开了的稿件有 ${manuscripts.length} 份：`,
    body: manuscripts.map(manuscriptLines).join("\n"),
    next: lines([others, "写 manuscript（id 或题名的一部分）看其中一份。"]),
  };
}

function compiled({ latest, pdf }: WritingCompileStatus): string {
  if (!latest) return "还没有编译过";
  const errors = latest.problems.filter((p) => p.severity === "error").length,
    warnings = latest.problems.length - errors,
    counts = [
      errors && `${errors} 处错误`,
      warnings && `${warnings} 条警告`,
    ].filter(Boolean);
  return `最近一次编译${{ queued: "还在排队", running: "还没有完", succeeded: "成功", failed: "失败", "timed-out": "超过了时限" }[latest.state]}（${ago(latest.finished_at ?? latest.started_at)}${pdf ? `，PDF ${pdf.pages} 页` : ""}）${counts.length ? `，${counts.join("、")}` : ""}`;
}

/** One page about a manuscript, and how to read on. */
function overview(draft: Draft): Answer {
  const { manuscript: m, notes, compile } = draft.read,
    texts = new Map(draft.texts.map((file) => [file.file_id, file])),
    reached = new Set(draft.whole.lines.map((line) => line.file.file_id)),
    open = notes.filter((note) => note.state === "open").length,
    { places, keys, wanting } = citedIn(draft.whole, referencesOf(draft)),
    files = [...m.files].sort((a, b) => (a.path < b.path ? -1 : 1)),
    aside = draft.tex.filter((file) => !reached.has(file.file_id));
  return {
    head: `id ${m.manuscript_id} · 使用者的身份：${ROLE_NAMES[m.role]} · ${ago(m.updated_at)}改过`,
    body: lines([
      named(m.title) || "（没有题名）",
      quoted(
        `成员：${m.members.map((one) => named(one.display_name)).join("、")}`,
      ),
      said(
        `${compiled(compile)}。批注没处理的 ${open} 条。引用 ${places.length} 处、不同的 ${keys} 篇${wanting ? `，其中 ${wanting} 篇没有书目` : ""}。`,
      ),
      said(`文件 ${files.length} 个：`),
      ...files.slice(0, FILES).map((file) => {
        const text = texts.get(file.file_id);
        return [
          named(file.path),
          text
            ? `${text.text.split("\n").length} 行`
            : `${Math.ceil(file.bytes / 1024)} KB${file.kind === "asset" ? "，图或附件" : ""}`,
          file.file_id === m.main_file && "主文件",
        ]
          .filter(Boolean)
          .join(" · ");
      }),
      files.length > FILES && said(`另有 ${files.length - FILES} 个没有列出。`),
      draft.sections.length > 0 &&
        said("大纲（序号、标题、起止行、字数，都含下级）："),
      ...draft.sections.slice(0, SECTIONS).map(sectionLine),
      draft.sections.length > SECTIONS &&
        said(`另有 ${draft.sections.length - SECTIONS} 节没有列出。`),
      !draft.main && said("还认不出主文件，几个 .tex 按文件名排在一起。"),
      draft.main &&
        aside.length > 0 &&
        said(
          `有 ${aside.length} 个 .tex 没有被主文件用到，不在大纲里，要用 file 读。`,
        ),
    ]),
    next: lines([
      "接着读（都要带上 manuscript）：",
      "- 一节：section 写大纲里的序号",
      `- 几行：${args({ lines: "1-60" })}，不是主文件时加 file`,
      places.length > 0 && '- 引用和它们在库里是哪一篇：part: "citations"',
      notes.length > 0 && '- 批注：part: "notes"',
      (compile.latest?.problems.length ?? 0) > 0 &&
        '- 编译的错误与警告：part: "problems"',
    ]),
  };
}

/** The lines that `section`, or `file` and `lines`, name. */
async function chosen(
  desk: Desk,
  draft: Draft,
  { section, file, lines: range }: Asked,
): Promise<{ readonly run: Run; readonly what: string }> {
  if (section) {
    if (file || range)
      throw new ReadProblem("section 和 file、lines 不能一起写，留一样。");
    const { number, run } = draft.section(section);
    return { run, what: `第 ${number} 节` };
  }
  let of = draft.main ?? (draft.tex.length === 1 ? draft.tex[0] : undefined);
  if (file) {
    const named = draft.file(file);
    of =
      draft.texts.find((one) => one.file_id === named.file_id) ??
      (await desk.file(draft.read.manuscript.manuscript_id, named.file_id));
  }
  if (!of)
    throw new ReadProblem("这份稿件还认不出主文件，lines 要和 file 一起写。");
  const all = linesOf(of);
  if (!range) return { run: new Run(all), what: "整个文件" };
  const [, from, to = from] =
      /^(\d{1,9})(?:\s*[-–—~]\s*(\d{1,9}))?$/u.exec(range) ?? [],
    [first, last] = [Number(from), Number(to)];
  if (!from || first < 1 || last < first)
    throw new ReadProblem('lines 写成 "120-180" 或 "120"，从 1 数起。');
  if (first > all.length)
    throw new ReadProblem(`这个文件只有 ${all.length} 行。`);
  return { run: new Run(all.slice(first - 1, last)), what: "选的几行" };
}

/** As much of a line as fits, up to a space if there is one. */
function cut(text: string, bytes: number): string {
  let [end, size] = [0, 0];
  for (const sign of text) {
    size += Buffer.byteLength(sign);
    if (size > bytes) break;
    end += sign.length;
  }
  const space = text.lastIndexOf(" ", end - 1) + 1;
  return text.slice(0, end < text.length && space > end / 2 ? space : end);
}

/** The source with its line numbers. */
function source(
  { run, what }: { readonly run: Run; readonly what: string },
  more: string | undefined,
  scope: readonly string[],
): Answer {
  const { text, starts, lines: all } = run,
    given = (position: number) => [...scope, text.slice(0, position)],
    start = takeMore(more, given),
    first = run.at(start),
    out: string[] = [];
  let [at, size, i, broken] = [start, 0, first, false],
    path: string | undefined;
  for (; i < all.length && !broken; i++) {
    const { file, number, text: line } = all[i]!,
      rest = line.slice(at - starts[i]!);
    // A line is parted only when it fills an answer by itself.
    if (i > first && size + Buffer.byteLength(rest) > PAGE_BYTES) break;
    const piece = cut(rest, PAGE_BYTES);
    broken = piece.length < rest.length;
    if (file.path !== path)
      out.push(said("在文件："), named((path = file.path)));
    out.push(`${number}\t${quoted(piece)}`);
    size += Buffer.byteLength(piece) + 8;
    at += piece.length + (broken ? 0 : 1);
  }
  const left = broken || i < all.length;
  return {
    head: `${what}，共 ${all.length} 行${run.files > 1 ? `，跨 ${run.files} 个文件` : ""}${left || start ? "，这里是其中一段" : ""}。每行前面是行号和一个制表符，后面是原文。`,
    body: out.join("\n"),
    next: lines([
      start > starts[first]! &&
        `第 ${all[first]!.number} 行很长，这里从它中间接着。`,
      left && `${broken ? "最后一行没有给完。" : ""}${moreFrom(at, given)}`,
    ]),
  };
}

/** What stands around a point of the line it is in; what took the place of words is mostly before it. */
function lineAround(text: string, at: number): string {
  const start = text.lastIndexOf("\n", at - 1) + 1,
    next = text.indexOf("\n", at),
    end = next < 0 ? text.length : next,
    [from, to] = [Math.max(start, at - 160), Math.min(end, at + 80)];
  return `${from > start ? "…" : ""}${text
    .slice(from, to)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "")
    .trim()}${to < end ? "…" : ""}`;
}

function placeOf(draft: Draft, { file_id, place, quote }: WritingAgentNote) {
  const path = draft.read.manuscript.files.find(
      (one) => one.file_id === file_id,
    )?.path,
    text = draft.texts.find((one) => one.file_id === file_id)?.text;
  return {
    path: named(path ?? "（文件已删除）"),
    line: place ? `第 ${place.line} 行` : "",
    gone: !place || place.from === place.to,
    now:
      !place || text === undefined
        ? ""
        : place.from === place.to
          ? lineAround(text, place.from) || "（空行）"
          : text.slice(place.from, place.to) === quote
            ? ""
            : text.slice(place.from, place.to),
  };
}

function noteLines(draft: Draft, note: WritingAgentNote): string {
  const { path, line, gone, now } = placeOf(draft, note),
    who = (by: { readonly display_name: string }, agent: string | null) =>
      `${named(by.display_name)}${agent === null ? "" : ` 的 Agent（${named(agent)}）`}`;
  return lines([
    said(
      `批注 id ${note.note_id} · ${gone ? `原文已经不在了${line && `，原来在${line}`}` : line} · ${STATES[note.state]}${note.mine ? " · 你写的" : ""} · ${ago(note.at)}`,
    ),
    [who(note.by, note.agent), path].join(" · "),
    said("说的是这段原文："),
    quoted(clip(note.quote, 1_500)),
    now &&
      lines([
        said(gone ? "那一行现在是：" : "那里现在是："),
        quoted(clip(now, 1_500)),
      ]),
    note.text.trim() && lines([said("意见："), quoted(note.text)]),
    note.replacement !== null &&
      lines([
        said(note.replacement ? "改成：" : "改法是删掉这段。"),
        quoted(clip(note.replacement, 6_000)),
      ]),
    ...note.replies.map((reply) =>
      lines([
        said(`回复，${ago(reply.at)}：`),
        quoted(`${who(reply.by, reply.agent)}：${reply.text}`),
      ]),
    ),
  ]);
}
/** One that it wrote itself: enough to know it again. */
function ownLine(draft: Draft, note: WritingAgentNote): string {
  const { path, line, gone } = placeOf(draft, note);
  return [
    `id ${note.note_id}`,
    `${path} ${line}${gone ? "（原文已经不在了）" : ""}`,
    STATES[note.state],
    note.replies.length > 0 && `${note.replies.length} 条回复`,
    clip(named(note.quote), 60),
  ]
    .filter(Boolean)
    .join(" · ");
}

interface Item {
  readonly text: string;
  /** What it says, without how long ago that was. */
  readonly is: string;
}
function listed(
  items: readonly Item[],
  head: (from: number, to: number) => string,
  more: string | undefined,
  scope: readonly string[],
  after: string,
): Answer {
  const given = (position: number) => [
      ...scope,
      ...items.slice(0, position).map((item) => item.is),
    ],
    start = takeMore(more, given),
    end = pageEnd(
      items.map((item) => Buffer.byteLength(item.text)),
      start,
    );
  return {
    head: head(start + 1, end),
    body: items
      .slice(start, end)
      .map((item) => item.text)
      .join("\n"),
    next: lines([end < items.length && moreFrom(end, given), after]),
  };
}

const BY_PEOPLE =
  "处理状态由人在网页上标，你标不了；稿件的正文改了，它也不会自己变。";
/** Those of others in full; its own, which it knows, after them on a line each. */
function listNotes(
  draft: Draft,
  { all, more, note: id }: Asked,
  scope: string[],
) {
  const { notes } = draft.read;
  if (id) {
    const note = notes.find((one) => one.note_id === id.toLowerCase());
    if (!note)
      throw new ReadProblem(
        '没有这条批注，可能已经收回。part: "notes" 列出现在有的。',
      );
    return {
      head: "这一条的全文：",
      body: noteLines(draft, note),
      next: BY_PEOPLE,
    };
  }
  const shown = all ? notes : notes.filter((note) => note.state === "open"),
    theirs = shown.filter((note) => !note.mine),
    mine = shown.filter((note) => note.mine),
    done = notes.length - shown.length,
    others = done ? `另有 ${done} 条处理过的，加 all: true 才列。` : "";
  if (!shown.length)
    return { head: `没有${all ? "" : "没处理的"}批注。${others}` };
  return listed(
    [...theirs, ...mine].map((note, i) => ({
      text: note.mine
        ? lines([
            i === theirs.length && said("你自己写的，一条一行："),
            ownLine(draft, note),
          ])
        : noteLines(draft, note),
      is: JSON.stringify([
        ...[note.note_id, note.state, note.text, note.replacement],
        note.replies.length,
      ]),
    })),
    (from, to) =>
      `${all ? "批注" : "没处理的批注"} ${shown.length} 条：别人写的 ${theirs.length} 条，你写的 ${mine.length} 条在后。这里是第 ${from}–${to} 条，旧的在前。${others}`,
    more,
    scope,
    lines([
      mine.length > 0 && '自己写的某一条要看全文和回复，写 note: "<id>"。',
      BY_PEOPLE,
    ]),
  );
}

function listProblems(
  draft: Draft,
  more: string | undefined,
  scope: readonly string[],
): Answer {
  const { compile } = draft.read,
    problems = compile.latest?.problems ?? [],
    { wanting } = citedIn(draft.whole, referencesOf(draft)),
    after = lines([
      "正文改了会自动重新编译。",
      wanting > 0 &&
        `有 ${wanting} 篇引用没有书目，是哪几处看 part: "citations"。`,
    ]);
  if (!problems.length) return { head: `${compiled(compile)}。`, next: after };
  return listed(
    problems.map((p) => {
      const text = lines([
        said(
          `${p.severity === "error" ? "错误" : "警告"}${p.line === null ? "" : `，第 ${p.line} 行`}：`,
        ),
        p.file !== null && named(p.file),
        p.message !== null && quoted(clip(p.message, 600)),
        quoted(clip(p.original, 600)),
      ]);
      return { text, is: text };
    }),
    (from, to) => `${compiled(compile)}。这里是第 ${from}–${to} 条。`,
    more,
    scope,
    after,
  );
}

/** The `manuscript` tool. */
export const readManuscript: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const desk = Desk.of(host, signal),
        asked = takeArguments(MANUSCRIPT_TOOL, input) as Asked,
        { manuscript, section, file, lines: range, note, more } = asked,
        part = asked.part ?? (note ? "notes" : undefined),
        placed = section ?? file ?? range;
      if (!manuscript) {
        if (Object.keys(asked).length)
          throw new ReadProblem(
            "缺少 manuscript：写稿件的 id 或题名的一部分。不带参数调用看有哪些。",
          );
        return listManuscripts(desk);
      }
      if (placed && (part === "notes" || part === "problems"))
        throw new ReadProblem(
          `part: "${part}" 列的是整份稿件的，不能和 section、file、lines 一起写。`,
        );
      if (note && part !== "notes")
        throw new ReadProblem('note 只和 part: "notes" 一起写。');
      const draft = new Draft(await desk.open(manuscript)),
        scope = [
          draft.read.manuscript.manuscript_id,
          ...[section, file, range, part, asked.all].map(String),
        ];
      switch (part) {
        case "notes":
          return listNotes(draft, asked, scope);
        case "problems":
          return listProblems(draft, more, scope);
        case "citations": {
          const { run } = placed
            ? await chosen(desk, draft, asked)
            : { run: draft.whole };
          return listCitations(q, draft, run, more, scope, signal);
        }
      }
      if (placed) return source(await chosen(desk, draft, asked), more, scope);
      if (more) throw new ReadProblem("more 要和上次的其他参数一起写。");
      return overview(draft);
    },
    undefined,
    MANUSCRIPT_NOTICE,
  );
