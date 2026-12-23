import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  ContractValidationError,
  MARK_COLOR_LABELS,
  MARK_COLORS,
  MARK_LIMITS,
  NOTE_LIMITS,
  type LiteratureDetail,
  type LiteratureNote,
  type MarkColor,
  type ReadingMark,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { executeMaintenance } from "../../entry/maintenance-operations.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";
import {
  clip,
  inWords,
  lines,
  type AgentHost,
  type AgentWork,
} from "../agent-tool.js";
import { findPaper } from "../read/find.js";
import {
  colorName,
  listMarks,
  markLines,
  noteLines,
  paperNotes,
} from "../read/parts.js";
import { args, NOTICE, quoted, said, type Answer } from "../read/voice.js";
import { Finder } from "./stretch.js";

/** What the Web page marks with until another is chosen. */
const COLOR: MarkColor = "blue";
const OLD_BYTES = 8_000;
export const ANNOTATE_TOOL: Tool = {
  name: "annotate",
  description:
    "Highlight a passage of a paper, write a note on it or on the whole paper, or change, remove or restore one. Name the passage by its place or its exact words; one with only a PDF works too. With just a note it is about the whole paper. Ids are in read with part notes. Only when the person wants it.",
  inputSchema: {
    type: "object",
    properties: {
      paper: text(300, "Paper id or DOI."),
      place: text(60, "A place from another answer."),
      words: text(2_000, "Instead of place: the original, word for word."),
      note: text(NOTE_LIMITS.body, "In the person's words or language."),
      color: text(20, `${MARK_COLORS.join(", ")}; ${COLOR} if left out.`),
      change: text(
        40,
        "Id of a highlight or note; note replaces its whole text.",
      ),
      remove: text(40, "Id of a highlight or note to take away."),
      remove_note: text(
        40,
        "Id of a highlight to keep while its note is taken away.",
      ),
      restore: text(40, "Id of one that was taken away, to put it back."),
    },
    required: ["paper"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const GONE = '没有改。它刚刚被去掉了。用 read 的 part: "notes" 看现在有哪些。';
const PROBLEMS: Readonly<Record<string, string>> = {
  "attachment-requires-collected":
    '没有写。这篇还是候选，整篇的笔记只能记在文献库里的文献上。使用者同意的话，先用 organize 的 status: "keep" 收进文献库再写；在某一句上划线、写笔记现在就可以。',
  "attachment-limit": "没有写。这篇的附件和笔记到了上限，请使用者先移除一些。",
};
const IS_GONE = /^(?:mark|note)-(?:not-found|deleted|removed)$/u;
const TOO_LONG = `写在划线上的笔记最多 ${MARK_LIMITS.note} 个字符。长的记成整篇的笔记。`;
const BACK = "放回来了：";
const STAYS = "它没有被去掉，还在：";
const codeOf = (error: unknown) =>
  String((error as { code?: unknown } | null)?.code);
type Given = { readonly [K in string]?: string };

function colorOf(value: string): MarkColor {
  const wanted = value.toLowerCase().replace(/色$/u, ""),
    found = MARK_COLORS.find((c) =>
      [c, colorName(c)[0], MARK_COLOR_LABELS[c]].includes(wanted),
    );
  if (found) return found;
  throw new ReadProblem(
    `什么都没有做。没有 "${value}" 这种颜色。可以用 ${MARK_COLORS.map((c) => `${c}（${colorName(c)}）`).join("、")}。`,
  );
}
/** What was there is told, since nothing else keeps it. */
const before = (old: string) =>
  old && lines([said("原来写的是："), quoted(clip(old, OLD_BYTES))]);

class Annotator {
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
    private readonly host: AgentHost,
    private readonly paper: LiteratureDetail,
    private readonly id = paper.literature.literature_id,
  ) {}

  /** On a passage, or without one on the paper as a whole. */
  async write(given: Given, color = COLOR): Promise<Answer> {
    const { place, words, note = "" } = given,
      literature_id = this.id;
    if (!place && !words) {
      const { note_id } = await this.save<LiteratureNote>("notes", "create", {
        ...{ literature_id, title: null, body: note },
      });
      return { head: `记好了，是整篇的笔记，不在某一句上。id ${note_id}。` };
    }
    const finder = new Finder(this.q, this.paper, this.signal),
      { pages, ...passage } = await finder.passage(place, words ?? ""),
      { mark_id } = await this.save<ReadingMark>("marks", "create", {
        ...{ literature_id, kind: "highlight", color, note },
        ...passage,
      });
    return {
      head: `划好了${note && "，笔记写在上面"}。id ${mark_id}，${pages.length ? `第 ${pages.join("–")} 页` : "页码未知"}，${colorName(color)}。划到的是：`,
      body: quoted(passage.quote),
    };
  }

  async change(
    value: string,
    note?: string,
    color?: MarkColor,
  ): Promise<Answer> {
    const { id, mark, note: held } = await this.held(value);
    if (mark) {
      if (note && note.length > MARK_LIMITS.note)
        throw new ReadProblem(`没有改。${TOO_LONG}`);
      await this.save("marks", "update", {
        mark_id: id,
        ...(note === undefined ? {} : { note }),
        ...(color ? { color } : {}),
      });
      return {
        head: `改好了：划线 id ${id}${color ? `，现在是${colorName(color)}` : ""}。`,
        body: note === undefined ? "" : before(mark.note),
      };
    }
    if (color || !note)
      throw new ReadProblem(
        `没有改。这是整篇的笔记，${color ? "没有颜色，只能改 note" : "不要它了就用 remove"}。`,
      );
    const { revision: expected_revision, body } = held!,
      request = { note_id: id, expected_revision, body: note };
    try {
      await this.save("notes", "update", request);
    } catch (error) {
      if (codeOf(error) !== "note-revision-conflict") throw error;
      throw new ReadProblem(
        "没有改。刚才有人改过这条笔记，照写会盖掉他的内容。现在的内容在下面：和要写的合在一起，再调用一次。",
        lines([said(NOTICE), noteLines((await this.held(id)).note!)]),
      );
    }
    return { head: `改好了：笔记 id ${id}。`, body: before(body) };
  }

  async remove(value: string): Promise<Answer> {
    const { id, mark, note } = await this.held(value);
    if (mark) await this.save("marks", "delete", { mark_id: id });
    else await this.save("notes", "remove", { note_id: id });
    return {
      head: "去掉了：",
      body: mark ? markLines(mark) : noteLines(note!),
      next: `${mark ? "网页上没有恢复划线的地方，30 天内可以让我放回来" : "使用者可以在网页的“文献库 → 最近删除 → 附件与笔记”里恢复，也可以让我放回来"}：${args({ paper: this.id, restore: id })}`,
    };
  }
  /** A highlight taken away is in no list: only its own id leads to it. */
  async restore(value: string): Promise<Answer> {
    const { id, mark, note } = await this.held(value, true);
    if (mark) return { head: STAYS, body: markLines(mark) };
    if (note) {
      if (note.removed_at) await this.save("notes", "restore", { note_id: id });
      return { head: note.removed_at ? BACK : STAYS, body: noteLines(note) };
    }
    try {
      const request = { mark_id: id },
        back = await this.save<ReadingMark>("marks", "restore", request),
        { literature_id: on } = back;
      return {
        head:
          on === this.id
            ? BACK
            : `它不在这篇上，在 id ${on} 的那篇上，现在没有被去掉：`,
        body: markLines(back),
      };
    } catch (error) {
      if (
        error instanceof ReadProblem ||
        error instanceof ContractValidationError
      )
        throw new ReadProblem(
          `放不回来。没有 id 为 "${value}" 的划线或笔记：可能抄错了，或者划线去掉已经超过 30 天。还可以照原文重新划。`,
        );
      throw error;
    }
  }

  /** What has this id on the paper; a removed note only for its `restore`. */
  private async held(value: string, removed = false) {
    const id = value.toLowerCase(),
      marks = await listMarks(this.q, this.id, this.signal),
      mark = marks.find((m) => m.mark_id === id),
      [note] = mark ? [] : await paperNotes(this.q, this.id, this.signal, id);
    if (removed || mark || (note && !note.removed_at))
      return { id, mark, note };
    throw new ReadProblem(
      `什么都没有做。这篇没有 id 为 "${value}" 的划线或笔记：可能抄错了、已经去掉，或者在别的文献上。用 read 看有哪些：${args({ paper: this.id, part: "notes" })}。`,
    );
  }
  private async save<T>(
    what: "marks" | "notes",
    operation: string,
    request: Record<string, unknown>,
  ): Promise<T> {
    const app = await this.host.application();
    this.signal.throwIfAborted();
    try {
      // Once begun it is seen through, and its outcome told, cancelled or not.
      return (await executeMaintenance(app, what, { operation, request })) as T;
    } catch (error) {
      const code = codeOf(error),
        problem = IS_GONE.test(code) ? GONE : PROBLEMS[code];
      if (problem) throw new ReadProblem(problem);
      throw error;
    }
  }
}

/** What does not fit together, before anything is looked up. */
function misfit(given: Given): string | false | undefined {
  const { place, words, note, color, change } = given,
    passage = place ?? words,
    alone = ["remove", "remove_note", "restore"].find((name) => given[name]);
  if (!given.paper) return "缺少 paper：写文献 id 或 DOI。";
  if (alone)
    return Object.keys(given).length > 2 && `${alone} 单独用，只再写 paper。`;
  if (change)
    return passage
      ? "change 只改笔记和颜色，不能换位置。要换就 remove 旧的，再划新的，分两次调用。"
      : !(note ?? color) && "change 要再写 note 或 color，说明改成什么。";
  if (place && words) return "place 和 words 只写一个。";
  if (words && !/[\p{L}\p{N}]/u.test(words))
    return "words 里要有字，照抄要划的那几个字；只有标点没法找。";
  if (passage) return (note?.length ?? 0) > MARK_LIMITS.note && TOO_LONG;
  return (
    (color ?? !note) &&
    "要划线就写 place 或 words，要记整篇的笔记就只写 note（没有颜色），要改、去掉或放回已有的就写 change、remove 或 restore。"
  );
}

/** The `annotate` tool: the person's highlights and notes on one paper. */
export const annotate: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const given = takeArguments(ANNOTATE_TOOL, input, true) as Given,
        { change, remove, remove_note, restore } = given,
        wrong = misfit(given);
      if (wrong) throw new ReadProblem(`什么都没有做。${wrong}`);
      const color = given.color ? colorOf(given.color) : undefined;
      if (!host.maintenance)
        throw new ReadProblem(
          "这个 MCP 是以只读方式启动的，不能划线、写笔记。请使用者在网页上写，或在启动命令里加上 --maintenance 再连接。",
        );
      const paper = await findPaper(q, given.paper!);
      if (paper.deleted_at)
        throw new ReadProblem(
          "什么都没有做。这篇在“最近删除”里，要先恢复这篇文献。",
        );
      const annotator = new Annotator(q, signal, host, paper);
      if (remove) return annotator.remove(remove);
      if (restore) return annotator.restore(restore);
      if (remove_note) return annotator.change(remove_note, "");
      return change
        ? annotator.change(change, given.note, color)
        : annotator.write(given, color);
    },
    '服务器出错，不知道写成了没有。先用 read 的 part: "notes" 看，没有写成再试；还不行就告诉使用者。',
  );
