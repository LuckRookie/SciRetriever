import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  parseLiteratureMetadataField,
  PUBLICATION_FORMS,
  type Author,
  type Identifier,
  type LiteratureId,
  type LiteratureMetadata,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import {
  executeMaintenance,
  type MaintenanceOperation,
} from "../entry/maintenance-operations.js";
import { author } from "../literature/bibliography-import.js";
import { normalizeIdentityText } from "../literature/identity-rules.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import {
  listField,
  ReadProblem,
  takeArguments,
  textField as text,
} from "./agent-arguments.js";
import {
  clip,
  codeOf,
  inWords,
  lines,
  paperLines,
  type AgentHost,
  type AgentWork,
} from "./agent-tool.js";
import { foldersOf, knownTag, pickFolder, tagNamed } from "./find/names.js";
import { FOLDERS_TOOL, quote } from "./folders.js";
import { idOf, papersHere, papersNamed, type NamedPaper } from "./papers.js";
import { findPaper, identifiersIn } from "./read/find.js";
import { args, named, quoted, said, type Answer } from "./read/voice.js";

/** More than this many are trashed or dropped only after the person agreed. */
const UNASKED = 10;
const LISTED = 20;
const BIBLIOGRAPHY: Tool["inputSchema"] = {
  type: "object",
  properties: {
    title: text(2_000),
    authors: listField(1_000, 300, "All of them, as Family, Given."),
    year: { type: "integer" },
    venue: text(500),
    volume: text(100),
    issue: text(100),
    pages: text(100),
    type: { type: "string", enum: [...PUBLICATION_FORMS] },
    doi: text(300),
    abstract: text(20_000),
  },
  additionalProperties: false,
};
export const ORGANIZE_TOOL: Tool = {
  name: "organize",
  description: `Change up to 200 papers at once: folders, tags, keep in or drop from the library, trash, restore, or correct the bibliography of one. All names are checked first; answers how many changed and which did not. A new tag name makes a tag, a new folder needs folders. To trash or drop over ${UNASKED}, the first call only says what would go: ask the person, and never split the call to avoid that.`,
  inputSchema: {
    type: "object",
    properties: {
      papers: listField(200, 300, "Paper ids or DOIs."),
      into_folders: listField(20, 1_000, "Names, paths or ids."),
      out_of_folders: listField(20, 1_000),
      add_tags: listField(20, 256),
      remove_tags: listField(20, 256),
      status: {
        type: "string",
        enum: ["keep", "drop", "trash", "restore"],
        description:
          "keep: into the library. drop: back to the pool and out of all folders, which keeping it again does not undo. trash: can be restored.",
      },
      bibliography: {
        ...BIBLIOGRAPHY,
        description: "One paper only; just the fields to correct.",
      },
      confirm: text(
        40,
        "After the person agreed: the code the first call gave.",
      ),
    },
    required: ["papers"],
    additionalProperties: false,
  },
  annotations: FOLDERS_TOOL.annotations!,
};

/** Refusals of one paper, which say nothing of the others. */
const ALONE = ["literature-not-found", "library-trash-busy"];
const WHY: Readonly<Record<string, string>> = {
  "literature-not-found": "刚刚被删除或移走了",
  "library-trash-busy": "有任务正在处理它，等任务结束再删",
  "tag-limit": "它的标签已经满 64 个",
  "tag-unavailable": "标签或这一篇刚刚被别人改过",
  "metadata-revision-stale": "书目刚刚被别人改过，没有覆盖；看过再改",
  "folder-not-found": "这个文件夹刚刚被删掉了",
  "library-collection-pending": "文献库还在整理入库记录，过几分钟再试",
};
/** One change to these papers, as the operation behind it takes it. */
interface Step {
  readonly what: string;
  /** The folder or tag; a second step with the same one makes no sense. */
  readonly on?: string | undefined;
  readonly operation: MaintenanceOperation;
  readonly command: (ids: readonly LiteratureId[]) => unknown;
  /** Where the result has how many or which changed; without it, the one did. */
  readonly count?: string;
  readonly needs?: (paper: NamedPaper) => boolean;
  readonly tell?: (result: Record<string, unknown>) => string;
  readonly made?: string;
}
const status = (
  what: string,
  operation: MaintenanceOperation,
  count: string,
  more = {},
): Step => ({
  ...{ what, operation, count },
  command: (literature_ids) => ({
    ...more,
    selector: { kind: "literatures", literature_ids },
  }),
});
const STATUS: Readonly<Record<string, Step>> = {
  keep: status("加入文献库", "library-collect", "newly_collected"),
  drop: status(
    "移出文献库，回到文献池，也离开所有文件夹",
    "library-uncollect",
    "removed",
  ),
  trash: status("移到“最近删除”", "library-trash", "changed", {
    operation: "delete",
  }),
  restore: status("从“最近删除”恢复", "library-trash", "changed", {
    operation: "restore",
  }),
};
type Names = Readonly<Record<string, readonly string[] | undefined>>;
const doisOf = (m: LiteratureMetadata) =>
  m.identifiers.flatMap((i) => (i.namespace === "doi" ? i.value : []));
/** An author as shown, and by both names in either order. */
const spelled = ({
  display_name: name,
  family_name: family,
  given_name: given,
}: Author) =>
  [
    name,
    ...(family && given ? [`${family}, ${given}`, `${given} ${family}`] : []),
  ].map(normalizeIdentityText);
const fieldOf = (name: string) =>
  ((
    ({
      year: "publication_year",
      doi: "identifiers",
      type: "publication_form",
    }) as Record<string, string>
  )[name] ?? name) as "title";
/** A field of a bibliography as a person reads it. */
const shown = (m: LiteratureMetadata, name: string): string =>
  String(
    (name === "authors"
      ? m.authors.map((a) => a.display_name).join("; ")
      : name === "doi"
        ? doisOf(m)[0]
        : m[fieldOf(name)]) || "（空）",
  );
/** The DOI in the place of the first there is; any others stay. */
function withDoi(now: readonly Identifier[], doi: Identifier | undefined) {
  if (doi?.namespace !== "doi") return null;
  const first = now.find((i) => i.namespace === "doi"),
    others = now.filter(
      (i) => i === first || i.namespace !== "doi" || i.value !== doi.value,
    );
  return first ? others.map((i) => (i === first ? doi : i)) : [...now, doi];
}

class Organizer {
  private readonly told: string[] = [];
  private readonly body: string[] = [];
  private readonly failed: string[] = [];
  private places: Awaited<ReturnType<typeof foldersOf>> = [];
  private changed = 0;
  private papers: readonly NamedPaper[] = [];
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
    private readonly host: AgentHost,
  ) {}

  async work({
    bibliography,
    ...input
  }: Record<string, unknown>): Promise<Answer> {
    const given = takeArguments(ORGANIZE_TOOL, input) as Names & {
      readonly status?: string;
      readonly confirm?: string;
    };
    if (!this.host.maintenance)
      throw new ReadProblem(
        "这个 MCP 是以只读方式启动的，不能整理。请使用者在网页上改，或在启动命令里加上 --maintenance 再连接。",
      );
    // All of it is looked up before any of it is done.
    this.papers = await papersNamed(this.q, given.papers);
    const steps = [
      ...(await this.folders(given)),
      ...(await this.tags(given)),
      ...(bibliography ? await this.bibliography(bibliography) : []),
    ];
    this.check(given.status, steps, !!given.into_folders);
    const last = STATUS[given.status ?? ""];
    const end = given.status === "drop" || given.status === "trash";
    if (last) steps[end ? "push" : "unshift"](last);
    const ask = this.ask(given.status, steps, given.confirm);
    if (ask) return ask;
    this.signal.throwIfAborted();
    const candidates = () => this.papers.filter((p) => p.collected === false);
    let fresh = candidates(),
      gone: readonly NamedPaper[] = [];
    for (const step of steps) {
      const done = await this.run(step);
      if (step === STATUS.trash) gone = done.filter((p) => !p.deleted_at);
      // What is known of a paper in the trash says nothing of its tags.
      if (step === STATUS.restore) {
        const here = await papersHere(this.q, this.papers.map(idOf)),
          now = (papers: readonly NamedPaper[]) =>
            papers.flatMap((paper) => here.get(idOf(paper)) ?? []);
        this.tellPlaces(now(done.filter((paper) => paper.deleted_at)));
        this.papers = now(this.papers).filter((paper) => !paper.deleted_at);
        fresh = candidates();
      }
    }
    if (fresh.length && given.status !== "keep") {
      const ids = fresh.map(idOf),
        now = await this.q.query!.targetedSnapshot({ literature_ids: ids }),
        kept = now.items.filter((p) => p.collected).length;
      if (kept)
        this.told.push(`其中 ${kept} 篇原来在文献池里，现在加入了文献库。`);
    }
    const head = lines([
        this.failed.length > 0 && "有的没有做成，列在下面。",
        ...this.told.map((line) => `- ${line}`),
      ]),
      body = lines([...this.body, ...this.failed]);
    if (!this.changed && this.failed.length) throw new ReadProblem(head, body);
    return {
      head,
      body,
      next:
        gone.length > 0
          ? `可以恢复：加 status: "restore"，papers ${gone.length === this.papers.length ? "照这次写" : `只写这次删掉的 ${gone.length} 篇：${JSON.stringify(gone.map(idOf))}`}；使用者也可以在网页的“最近删除”里恢复。`
          : "",
    };
  }

  private async folders(given: Names): Promise<readonly Step[]> {
    const all = (this.places = await foldersOf(this.q, this.signal));
    return (
      [
        ["into_folders", "add", "放进"],
        ["out_of_folders", "remove", "移出"],
      ] as const
    ).flatMap(([argument, operation, what]) =>
      (given[argument] ?? []).map((name): Step => {
        const { folder_id, path } = pickFolder(all, name, argument);
        return {
          what: `${what}文件夹${quote(path)}`,
          on: folder_id,
          operation: "folders",
          command: (literature_ids) => ({
            operation,
            request: { folder_id, literature_ids },
          }),
          count: "changed",
        };
      }),
    );
  }
  private async tags(given: Names): Promise<readonly Step[]> {
    const steps: Step[] = [];
    for (const [argument, operation, what] of [
      ["add_tags", "add", "加"],
      ["remove_tags", "remove", "去掉"],
    ] as const)
      for (const name of given[argument] ?? []) {
        const tag_id =
          // What is written as an id is never the name of a new tag.
          operation === "add" && !/^[\da-f]{8}-[\da-f-]{27}$/iu.test(name)
            ? await knownTag(this.q, name, this.signal)
            : await tagNamed(this.q, name, this.signal, argument);
        steps.push({
          what: `${what}标签“${named(name)}”`,
          on: tag_id ?? name,
          operation: "tags",
          command: (literature_ids) => ({
            operation,
            request: { literature_ids, ...(tag_id ? { tag_id } : { name }) },
          }),
          count: "literature_ids",
          needs: ({ tags }) =>
            !!tags?.some((t) => t.tag_id === tag_id) !== (operation === "add"),
          ...(tag_id ? {} : { made: "这个标签原来没有，是新建的。" }),
        });
      }
    return steps;
  }
  /** The fields that differ, checked, and the change that corrects them. */
  private async bibliography(input: unknown): Promise<readonly Step[]> {
    const [paper, another] = this.papers;
    if (another)
      throw new ReadProblem(
        "bibliography 一次只能改一篇，什么都没有做。papers 里只写要改的那一篇。",
      );
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new ReadProblem(
        `bibliography 要写成一个对象，例如 {${args({ venue: "Carbon" })}}。`,
      );
    if (!Object.keys(input).length) return [];
    const given = takeArguments(
        { inputSchema: BIBLIOGRAPHY },
        input as Record<string, unknown>,
      ),
      { metadata: now, metadata_revision: expected_revision } = await this.q
        .metadataFields!.read(idOf(paper!), this.signal)
        .then((read) => ({ ...read, ...read.literature }));
    const empty = Object.keys(input).find((name) => !given[name]);
    if (empty)
      throw new ReadProblem(
        `bibliography 里的 ${empty} 是空的。空着的字段不会改，什么都没有做；去掉它再写。`,
      );
    const doi = identifiersIn(String(given.doi ?? ""))[0]?.[0],
      set = Object.entries(given).flatMap(([name, value]) => {
        const field = fieldOf(name);
        try {
          const wanted = parseLiteratureMetadataField(
            field,
            name === "authors"
              ? this.authors(now.authors, value as readonly string[])
              : name === "doi"
                ? withDoi(now.identifiers, doi)
                : value,
          );
          return shown({ ...now, [field]: wanted }, name) === shown(now, name)
            ? []
            : { name, field, value: wanted };
        } catch (error) {
          if (error instanceof ReadProblem) throw error;
          throw new ReadProblem(
            `bibliography 里的 ${name} 写得不对，什么都没有做。`,
          );
        }
      }),
      other =
        doi && set.some(({ name }) => name === "doi")
          ? await findPaper(this.q, doi.value).catch((error: unknown) => {
              if (error instanceof ReadProblem) return null;
              throw error;
            })
          : null;
    if (!set.length) {
      this.told.push("书目：写的和现在的一样，没有改。");
      return [];
    }
    return [
      {
        what: "改书目",
        operation: "metadata-edit",
        command: ([literature_id]) => ({
          literature_id,
          expected_revision,
          set: set.map(({ field, value }) => ({ field, value })),
          unlock: [],
        }),
        tell: ({ metadata }) => {
          const then = metadata as LiteratureMetadata,
            dois = doisOf(then),
            part = (label: string, value: string) =>
              `${said(label)}\n${quoted(clip(value, 1_000))}`;
          return lines([
            ...set.flatMap(({ name }) => [
              part(`${name} 改前：`, shown(now, name)),
              part("改后：", shown(then, name)),
            ]),
            !!given.doi &&
              dois.length > 1 &&
              part(`现在共有 ${dois.length} 个 DOI：`, dois.join("、")),
            other &&
              idOf(other) !== idOf(paper!) &&
              `${said("库里另一篇也有这个 DOI，可能是同一篇，请告诉使用者：")}\n${this.list([other])}`,
          ]);
        },
      },
    ];
  }
  /** The authors as written now; those there were keep what is known of them. */
  private authors(
    now: readonly Author[],
    names: readonly string[],
  ): readonly Author[] {
    const left = [...now],
      authors = names.map((name) => {
        const made = author(name),
          at = left.findIndex((old) =>
            spelled(old).some((one) => spelled(made).includes(one)),
          );
        return at < 0 ? made : left.splice(at, 1)[0]!;
      }),
      lost = left.filter((a) => a.orcid || a.affiliations.length);
    if (lost.length && authors.some((a) => !now.includes(a)))
      throw new ReadProblem(
        `这样改会丢掉 ${lost.length} 位作者的 ORCID 或单位，什么都没有做。是同一位就照抄下面括号前的名字；真要去掉，先只写留下的作者改一次，再加新的：`,
        lines(
          lost.map((a) =>
            named(
              `${a.display_name}（${[a.orcid && `ORCID ${a.orcid}`, ...a.affiliations.map(({ name }) => name)].filter(Boolean).join("；")}）`,
            ),
          ),
        ),
      );
    return authors;
  }
  /** Whether what was asked for can be done, and done together. */
  private check(
    status: string | undefined,
    steps: readonly Step[],
    into: boolean,
  ): void {
    const gone = this.papers.filter((paper) => paper.deleted_at),
      twice = steps.find(
        ({ on }, i) => on && steps.findIndex((s) => s.on === on) < i,
      );
    if (!status && !steps.length && !this.told.length)
      throw new ReadProblem(
        "没有写要改什么：文件夹、标签、status 或 bibliography 里至少写一样。",
      );
    if (twice || (status === "drop" && into))
      throw new ReadProblem(
        twice
          ? `“${twice.what}”和另一处写的是同一个文件夹或标签，什么都没有做。只留一处。`
          : "drop 会让文献离开所有文件夹，不能同时写 into_folders。什么都没有做。",
      );
    if (gone.length && status !== "restore" && (status !== "trash" || steps[0]))
      throw new ReadProblem(
        `有 ${gone.length} 篇在“最近删除”里，什么都没有做。加上 status: "restore" 先恢复，或从 papers 里去掉：`,
        this.list(gone),
      );
  }
  /** The folders these are in, with how many of them. */
  private foldersWith(papers: readonly NamedPaper[]) {
    return this.places.flatMap(({ folder_id: id, path }) => {
      const n = papers.filter((p) => p.folder_ids?.includes(id)).length;
      return n ? [{ id, name: quote(path), n }] : [];
    });
  }
  /** Where papers are that came back from the trash. */
  private tellPlaces(papers: readonly NamedPaper[]): void {
    const places = this.foldersWith(papers),
      none = papers.filter((p) => !p.folder_ids?.length).length,
      listed = places.slice(0, LISTED).map(({ name, n }) => `${name} ${n} 篇`);
    if (papers.length)
      this.told.push(
        `恢复的 ${papers.length} 篇${
          places.length
            ? `回到了文件夹：${listed.join("，")}${places.length > LISTED ? `，等 ${places.length} 个` : ""}${none ? `；${none} 篇没有回到任何文件夹` : ""}`
            : "没有回到任何文件夹"
        }。`,
      );
  }
  private list(papers: readonly NamedPaper[]): string {
    return lines([
      ...papers
        .slice(0, LISTED)
        .flatMap((paper) => [said(`id ${idOf(paper)}`), paperLines(paper)]),
      papers.length > LISTED &&
        said(`另有 ${papers.length - LISTED} 篇没有列出。`),
    ]);
  }
  /** What there is to agree to before many papers go; `confirm` is for just that. */
  private ask(
    status: string | undefined,
    steps: readonly Step[],
    confirm: string | undefined,
  ): Answer | undefined {
    if (status !== "trash" && status !== "drop") return;
    const trash = status === "trash",
      going = this.papers.filter((paper) =>
        trash ? !paper.deleted_at : paper.collected !== false,
      ),
      kept = going.filter((paper) => paper.collected !== false).length,
      left = trash
        ? []
        : this.foldersWith(going).map(
            ({ id, name, n }) => `${id} ${name}：${n} 篇`,
          ),
      others = steps.slice(0, -1).map(({ what }) => what),
      code = codeOf([status, ...others, ...left, ...going.map(idOf).sort()]);
    if (going.length <= UNASKED || confirm === code) return;
    return {
      head: lines([
        `还没有做，什么都没有改。${confirm ? "确认码对不上：抄错了，或者上次说明之后有变化。现在" : ""}会把 ${going.length} 篇${trash ? `（文献库里的 ${kept} 篇，文献池里的 ${going.length - kept} 篇）移到“最近删除”，可以恢复` : `移出文献库，回到文献池${going.length < this.papers.length ? `（另外 ${this.papers.length - going.length} 篇本来就在文献池里）` : ""}`}。`,
        others.length > 0 &&
          `同时对写的 ${this.papers.length} 篇：${others.join("；")}。`,
        !trash &&
          (left.length
            ? "它们会离开下面的文件夹，以后再加入也不会回去："
            : "它们现在不在任何文件夹里。"),
        ...left.map((line) => `- ${line}`),
      ]),
      body: this.list(going),
      next: `先把上面的告诉使用者，他同意后参数照原样再写一遍，加上 ${args({ confirm: code })}。不要为了不问而拆成几次。`,
    };
  }

  /** One step for all, or for each alone if one is refused; returns those done. */
  private async run(step: Step): Promise<readonly NamedPaper[]> {
    const { what, needs, count, tell, made } = step,
      todo = needs ? this.papers.filter(needs) : this.papers,
      failed = new Map<NamedPaper, string>(),
      refuse = (paper: NamedPaper, code: string) =>
        failed.set(
          paper,
          (Object.hasOwn(WHY, code) && WHY[code]) ||
            "服务器出错，不知道做成了没有，看过再试",
        );
    let changed = 0;
    const ask = async (papers: readonly NamedPaper[]): Promise<void> => {
      try {
        // Once begun it is seen through, and its outcome told, cancelled or not.
        const result = (await executeMaintenance(
            await this.host.application(),
            step.operation,
            step.command(papers.map(idOf)),
          )) as Record<string, unknown> & {
            readonly failed?: readonly Record<string, string>[];
          },
          done = count ? result[count] : 1;
        changed += Array.isArray(done) ? done.length : Number(done);
        for (const { literature_id, code } of result.failed ?? [])
          refuse(papers.find((p) => idOf(p) === literature_id)!, code!);
        if (tell) this.body.push(tell(result));
      } catch (error) {
        if (catalogCorruption(error)) throw error;
        const code = String((error as { code?: unknown } | null)?.code);
        if (ALONE.includes(code) && papers.length > 1)
          for (const paper of papers) await ask([paper]);
        else for (const paper of papers) refuse(paper, code);
      }
    };
    if (todo.length) await ask(todo);
    const n = failed.size,
      same = this.papers.length - changed - n,
      whys = new Set(failed.values());
    this.changed += changed;
    this.told.push(
      `${what}：${[
        changed && `${changed} 篇`,
        same && `原来就是这样的 ${same} 篇`,
        n && `没成的 ${n} 篇`,
      ]
        .filter(Boolean)
        .join("，")}。${(changed && made) || ""}`,
    );
    const alike = n > 1 && n === todo.length && whys.size === 1;
    for (const [paper, why] of alike ? [] : [...failed].slice(0, LISTED))
      this.failed.push(
        said(`没成：id ${idOf(paper)}，${what}：${why}。`),
        paperLines(paper),
      );
    if (alike || n > LISTED)
      this.failed.push(
        said(
          `没成：${what}，${alike ? `${n} 篇都是：${[...whys][0]}` : `另有 ${n - LISTED} 篇没有列出`}。`,
        ),
      );
    return todo.filter((paper) => !failed.has(paper));
  }
}

/** The `organize` tool. */
export const organizePapers: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    () => new Organizer(q, signal, host).work(input),
    "服务器出错，不知道做成了没有。先用 find 或 read 看过再试；还不行就告诉使用者。",
  );
