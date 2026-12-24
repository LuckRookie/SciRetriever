import {
  parseLiteratureId,
  type LiteratureSearchItem,
  type WritingAgentNote,
  type WritingAgentNoteRequest,
  type WritingNote,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { createBibliographyStreamEncoder } from "../../literature/bibliography.js";
import { citationsIn, withKeys, withoutComments } from "../../writing/latex.js";
import { ReadProblem } from "../agent-arguments.js";
import { clip, inWords, lines, type AgentWork } from "../agent-tool.js";
import { withoutAbstract } from "../export.js";
import { papersHere } from "../papers.js";
import { named, quoted, said, type Answer } from "../read/voice.js";
import { takeSuggestion, type NewNote } from "./arguments.js";
import { Desk, DeskProblem, MANUSCRIPT_NOTICE, VIEWER } from "./desk.js";
import { Draft } from "./draft.js";
import { locate } from "./quote.js";

const PAPER = "paper:";
const BY_PEOPLE = "要由人在网页上采用，稿件的正文现在没有变。";
const FAILED =
  '服务器出错，不知道写成了没有。先用 manuscript 的 part: "notes" 看一眼，没有再写；还不行就告诉使用者。';
type Cites = NonNullable<WritingAgentNoteRequest["cites"]>;

/** The keys in some words that name papers of the library, as they are written there. */
const paperKeys = (words = ""): readonly string[] => [
  ...new Set(
    [...citationsIn(withoutComments(words))]
      .flatMap(({ keys }) => keys)
      .filter((key) => key.startsWith(PAPER)),
  ),
];
function idIn(key: string): string {
  try {
    return parseLiteratureId(key.slice(PAPER.length).toLowerCase());
  } catch {
    throw new ReadProblem(
      `\\cite{${key.slice(0, 80)}} 不对：paper: 后面写 find 给出的 id，要写全。`,
    );
  }
}
/** Those that the replacements cite, read together. */
function papersIn(
  q: QueryApplication,
  replacements: readonly (string | undefined)[],
) {
  const ids = replacements.flatMap(paperKeys).flatMap((key) => {
    try {
      return [idIn(key)];
    } catch {
      return [];
    }
  });
  return papersHere(q, ids);
}
/** What goes with a replacement so that its papers get their keys. */
function citesOf(
  replacement: string | undefined,
  papers: ReadonlyMap<string, LiteratureSearchItem>,
): { readonly cites?: Cites } {
  const keys = paperKeys(replacement),
    left = withKeys(withoutComments(replacement ?? ""), (key) =>
      keys.includes(key) ? "" : null,
    );
  // Accepted, it would stand in the text as it is.
  if (/paper:\s*[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/iu.test(left))
    throw new ReadProblem(
      "replacement 里有没写在引用命令里的 paper:<id>，换不成引用键。写成 \\cite{paper:<id>}；几篇写在同一个花括号里，用逗号隔开，冒号后面不留空格。",
    );
  if (keys.length > 20)
    throw new ReadProblem("一条里最多引用 20 篇文献库的文献，分成几条写。");
  if (!keys.length) return {};
  return {
    cites: keys.map((placeholder) => {
      const id = idIn(placeholder),
        paper = papers.get(id);
      if (!paper || paper.deleted_at)
        throw new ReadProblem(
          `文献库里没有 id 为 ${id} 的文献${paper ? "（在“最近删除”里）" : ""}。用 find 找到它的 id 再写。`,
        );
      if (paper.needs_metadata || !paper.literature.metadata.title)
        throw new ReadProblem(
          `id ${id} 这篇的书目还没认出来，不能引用。先补上书目。`,
        );
      return {
        placeholder,
        bibtex: new TextDecoder()
          .decode(
            createBibliographyStreamEncoder("bibtex").encode([
              withoutAbstract(paper),
            ]),
          )
          .trim(),
      };
    }),
  };
}
const citedLines = ({ cites }: WritingNote): string =>
  cites.length
    ? lines([
        said("采用时会一起写进书目（引用键 · 哪一篇 · 哪个文件）："),
        ...cites.map((c) =>
          [c.key, c.label, c.bib_file].map(named).join(" · "),
        ),
      ])
    : "";

class Suggester {
  private readonly id: string;
  constructor(
    private readonly q: QueryApplication,
    private readonly desk: Desk,
    private readonly draft: Draft,
  ) {
    this.id = draft.read.manuscript.manuscript_id;
  }

  /** One after the other: what cannot be written does not keep the others back. */
  async write(notes: readonly NewNote[]): Promise<Answer> {
    const papers = await papersIn(
      this.q,
      notes.map((note) => note.replacement),
    );
    return this.each(
      notes,
      async (asked) => {
        const { note, line, path } = await this.one(asked, papers);
        return [
          `id ${note.note_id}，第 ${line} 行，在：`,
          lines([named(path), quoted(clip(note.quote, 200)), citedLines(note)]),
        ];
      },
      ["写好了", "没有写成", BY_PEOPLE],
    );
  }
  private async one(
    { quote, text = "", replacement, file, line }: NewNote,
    papers: ReadonlyMap<string, LiteratureSearchItem>,
  ) {
    if (!text.trim() && replacement === undefined)
      throw new ReadProblem("text 和 replacement 至少写一个。");
    const cited = citesOf(replacement, papers),
      found = locate(this.draft, quote, file, line);
    if (replacement === found.quote)
      throw new ReadProblem("replacement 和原文一模一样，没有要改的。");
    const note = await this.desk.note(this.id, {
      file_id: found.file.file_id,
      ...{ quote: found.quote, at: found.at, text },
      replacement: replacement ?? null,
      ...cited,
    });
    return { note, line: found.line, path: found.file.path };
  }

  async withdraw(ids: readonly string[]): Promise<Answer> {
    return this.each(
      ids,
      async (id) => {
        const note = this.own(id);
        await this.desk.withdraw(this.id, note.note_id);
        return [
          `id ${note.note_id}，它说的是：`,
          quoted(clip(note.quote, 200)),
        ];
      },
      ["收回了", "没有收回", ""],
    );
  }

  private async each<T>(
    all: readonly T[],
    /** What is said of it, and the manuscript's words. */
    work: (one: T) => Promise<readonly [string, string]>,
    [done, not, after]: readonly [string, string, string],
  ): Promise<Answer> {
    const told: string[] = [];
    let [count, unknown] = [0, 0];
    for (const [i, one] of all.entries()) {
      const nth = all.length > 1 ? `第 ${i + 1} 条` : "";
      try {
        const [own, words] = await work(one);
        told.push(said(`${nth}${done}：${own}`), words);
        count++;
      } catch (error) {
        if (!(error instanceof ReadProblem)) throw error;
        const reach = error instanceof DeskProblem ? error.reach : "one";
        if (reach === "unknown") unknown++;
        told.push(
          said(
            quoted(
              `${nth}${reach === "unknown" ? "说不准" : not}：${error.message}`,
            ),
          ),
          ...(error.list ? [error.list] : []),
        );
        if (reach === "one") continue;
        if (i + 1 < all.length)
          told.push(said(`后面的 ${all.length - i - 1} 条没有再试。`));
        break;
      }
    }
    const body = told.join("\n"),
      left = all.length - count - unknown;
    if (!count)
      throw new ReadProblem(
        unknown ? `${not}，或者说不准：` : `${not}：`,
        body,
      );
    return {
      head: `${done} ${count} 条批注${left ? `，${left} 条没有` : ""}${unknown ? `，${unknown} 条说不准` : ""}。${after}`,
      body,
    };
  }

  async reply(id: string, text: string): Promise<Answer> {
    const note = this.note(id);
    await this.desk.change(this.id, note.note_id, { operation: "reply", text });
    return {
      head: `回复好了，写在批注 id ${note.note_id} 下面。`,
    };
  }

  async edit(
    id: string,
    asked: { readonly text?: string; readonly replacement?: string },
  ): Promise<Answer> {
    const old = this.own(id),
      { text = old.text, replacement = old.replacement ?? undefined } = asked;
    if (asked.text === undefined && asked.replacement === undefined)
      throw new ReadProblem("没有改。text 和 replacement 至少写一个。");
    if (!text.trim() && replacement === undefined)
      throw new ReadProblem(
        "没有改。意见不能改成空的；不要这条批注了就用 withdraw 收回。",
      );
    if (replacement === old.quote)
      throw new ReadProblem("没有改。replacement 和原文一模一样。");
    // Its papers came with the words they were in, which now go.
    const keys = new Set(
        [...citationsIn(withoutComments(replacement ?? ""))].flatMap(
          (one) => one.keys,
        ),
      ),
      lost = old.cites.filter((cite) => keys.has(cite.key));
    if (lost.length)
      throw new ReadProblem(
        "没有改。原来的改法引用了文献库的文献，书目要重新带上：把 replacement 整个再写一遍，下面这几个键写成 \\cite{paper:<id>}。",
        lost
          .map((cite) => `${named(cite.key)} · ${named(cite.label)}`)
          .join("\n"),
      );
    const papers = await papersIn(this.q, [replacement]),
      note = await this.desk.change(this.id, old.note_id, {
        operation: "edit",
        ...{ text, replacement: replacement ?? null },
        ...citesOf(replacement, papers),
      });
    return {
      head: `改好了，批注 id ${note.note_id}。${BY_PEOPLE}原来写的是：`,
      body: lines([
        quoted(clip(old.text, 2_000)),
        old.replacement !== null &&
          lines([said("原来的改法："), quoted(clip(old.replacement, 2_000))]),
        citedLines(note),
      ]),
    };
  }

  private note(id: string): WritingAgentNote {
    const note = this.draft.read.notes.find(
      (one) => one.note_id === id.trim().toLowerCase(),
    );
    if (note) return note;
    throw new ReadProblem(
      `这份稿件里没有 id 为 ${id.slice(0, 40)} 的批注。用 manuscript 的 part: "notes" 看有哪些。`,
    );
  }
  /** One that this key wrote and nobody has dealt with. */
  private own(id: string): WritingAgentNote {
    const note = this.note(id);
    if (!note.mine)
      throw new ReadProblem(
        `批注 id ${note.note_id} 不是你写的，不能动。有话说就用 reply。`,
      );
    if (note.state !== "open")
      throw new ReadProblem(
        `批注 id ${note.note_id} 已经有人处理过，不能再动。`,
      );
    return note;
  }
}

/** The `suggest` tool. */
export const suggestChanges: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      const desk = Desk.of(host, signal),
        asked = takeSuggestion(input),
        draft = new Draft(await desk.open(asked.manuscript));
      if (draft.read.manuscript.role === "viewer")
        throw new DeskProblem(VIEWER);
      const suggester = new Suggester(q, desk, draft);
      switch (asked.kind) {
        case "notes":
          return suggester.write(asked.notes);
        case "withdraw":
          return suggester.withdraw(asked.notes);
        case "reply":
          return suggester.reply(asked.note, asked.text);
        case "edit":
          return suggester.edit(asked.note, asked);
      }
    },
    FAILED,
    MANUSCRIPT_NOTICE,
  );
