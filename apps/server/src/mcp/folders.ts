import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  ContractValidationError,
  type FolderImpact,
  type FolderNode,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import { executeMaintenance } from "../entry/maintenance-operations.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "./agent-arguments.js";
import {
  inWords,
  lines,
  type AgentHost,
  type AgentWork,
} from "./agent-tool.js";
import { foldersOf, pickFolder, type FolderPlace } from "./find/names.js";
import { args, named, type Answer } from "./read/voice.js";

const LISTED = 200;
/** Written as `parent`: under no folder. */
const TOP = "/";
export const FOLDERS_TOOL: Tool = {
  name: "folders",
  description:
    "List folders with paper counts, or create, rename, move or delete one. Deleting a folder keeps its papers but cannot be undone: the first call only says what would go; ask the person, then repeat it with the code it gave. To put papers in or take them out use folders_manage.",
  inputSchema: {
    type: "object",
    properties: {
      do: {
        type: "string",
        enum: ["list", "create", "rename", "move", "delete"],
        default: "list",
      },
      folder: text(
        1_000,
        "Which one: name, path (above / below) or id. With list, only what is under it.",
      ),
      name: text(128, "The new name, for create and rename."),
      parent: text(
        1_000,
        `The folder to create or move it under; "${TOP}" is the top.`,
      ),
      confirm: text(
        40,
        "Only for delete, after the person agreed: the code the first call gave.",
      ),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const PROBLEMS: Readonly<Record<string, string>> = {
  "folder-cycle": "文件夹不能放到自己或自己下面的文件夹里。换一个 parent。",
  "folder-name-conflict":
    "那里已经有同名的文件夹。换个名字，或直接用已有的那个。",
  "folder-not-found": "这个文件夹刚刚被删掉了。用 folders 重新列一次。",
};
const quote = (path: string) => `“${path.split(" / ").map(named).join(" / ")}”`;

/** What each of them has a use for; anything else would be ignored unseen. */
const USED: Readonly<Record<string, string>> = {
  list: "folder",
  create: "name、parent",
  rename: "folder、name",
  move: "folder、parent",
  delete: "folder、confirm",
};

class Folders {
  /** As they were before anything was changed. */
  private all: readonly FolderPlace[] = [];
  constructor(
    private readonly q: QueryApplication,
    private readonly signal: AbortSignal,
    private readonly host: AgentHost,
  ) {}

  async work(given: { readonly [K in string]?: string }): Promise<Answer> {
    const { do: doing = "list", folder, name, parent, confirm } = given,
      idle = Object.keys(given).filter(
        (key) => key !== "do" && !USED[doing]!.split("、").includes(key),
      );
    if (idle.length)
      throw new ReadProblem(
        `do: "${doing}"${given.do ? "" : "（没有写 do 时）"}只用 ${USED[doing]}，用不上 ${idle.join("、")}，什么都没有做。建在哪个文件夹下面用 parent 写；改名用 rename，换地方用 move，分两次调用。`,
      );
    if (doing !== "list" && !this.host.maintenance)
      throw new ReadProblem(
        "这个 MCP 是以只读方式启动的，只能列出文件夹，不能建、改名、移动或删除。请使用者在网页上改，或在启动命令里加上 --maintenance 再连接。",
      );
    this.all = await foldersOf(this.q, this.signal);
    const now = folder ? pickFolder(this.all, folder) : undefined;
    if (doing === "list") return this.list(now);
    if (!name && ["create", "rename"].includes(doing))
      throw new ReadProblem(`${doing} 要用 name 写新名字。`);
    if (doing === "create")
      return this.write(doing, { name, parent_id: this.under(parent) });
    if (!now)
      throw new ReadProblem(
        `${doing} 要用 folder 写是哪一个：名字、路径或 id。`,
      );
    const { folder_id } = now;
    if (doing === "delete") return this.delete(now, confirm);
    if (doing === "rename")
      return this.write("rename", { folder_id, name }, now);
    if (!parent)
      throw new ReadProblem(
        `move 要用 parent 写移到哪个文件夹下面；移到最上层写 ${args({ parent: TOP })}。`,
      );
    const parent_id = this.under(parent);
    if (parent_id === now.parent_id)
      return { head: `${quote(now.path)}本来就在那里，没有改。` };
    // Last of those already there.
    const position = this.all.filter((f) => f.parent_id === parent_id).length;
    return this.write("move", { folder_id, parent_id, position }, now);
  }
  private under(parent: string | undefined): string | null {
    return !parent || parent === TOP
      ? null
      : pickFolder(this.all, parent, "parent").folder_id;
  }
  /** These folders and all below them, each with how deep it is. */
  private below(
    tops: readonly FolderPlace[],
    depth = 0,
  ): readonly (readonly [FolderPlace, number])[] {
    return tops.flatMap((f) => [
      [f, depth] as const,
      ...this.below(
        this.all.filter((x) => x.parent_id === f.folder_id),
        depth + 1,
      ),
    ]);
  }

  /** The tree, or a part of it. A name cannot pass for the id ahead of it. */
  private list(top: FolderPlace | undefined): Answer {
    const rows = this.below(
      top ? [top] : this.all.filter((f) => f.parent_id === null),
    ).map(
      ([f, depth]) =>
        `${f.folder_id} · ${f.total_count} 篇 · ${"··".repeat(depth)}${named(f.name)}`,
    );
    return {
      head: `${top ? `${quote(top.path)}和它下面的，共` : "共"} ${rows.length} 个文件夹，每行是 id、篇数、名字，前面有点的在上一级里面。篇数含下级，同一篇只算一次。`,
      body: rows.slice(0, LISTED).join("\n"),
      next: lines([
        rows.length > LISTED &&
          `只列了前 ${LISTED} 个。写 folder 只看某一个下面的。`,
        "看里面的文献：find 的 folder 写 id 或名字。",
      ]),
    };
  }

  /** Said from what the change itself gave back: once done, nothing may fail. */
  private async write(
    operation: "create" | "rename" | "move",
    request: Record<string, unknown>,
    old?: FolderPlace,
  ): Promise<Answer> {
    const { folder_id, parent_id, name } = await this.change<FolderNode>({
        operation,
        request,
      }),
      above = this.all.find((f) => f.folder_id === parent_id),
      path = above ? `${above.path} / ${name}` : name;
    return {
      head: !old
        ? `建好了：${quote(path)}，id ${folder_id}。`
        : old.path === path
          ? `${quote(path)}本来就是这个名字，没有改。`
          : `${operation === "move" ? "移好了" : "改好了"}：${quote(old.path)} → ${quote(path)}，id ${folder_id}。`,
    };
  }
  private async change<T>(command: Record<string, unknown>): Promise<T> {
    const app = await this.host.application();
    this.signal.throwIfAborted();
    try {
      // Once begun it is seen through, and its outcome told, cancelled or not.
      return (await executeMaintenance(app, "folders", command)) as T;
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code);
      if (error instanceof ContractValidationError)
        throw new ReadProblem(
          "name 不能用：不超过 128 个字符，不含看不见的控制符。",
        );
      if (Object.hasOwn(PROBLEMS, code)) throw new ReadProblem(PROBLEMS[code]!);
      throw error;
    }
  }

  /** Deletes what was agreed to and no more: `confirm` stands for just that. */
  private async delete(
    now: FolderPlace,
    confirm: string | undefined,
  ): Promise<Answer> {
    const { folder_id } = now,
      scope = this.below([now]).map(
        ([f]) => `${f.folder_id} ${f.path} ${f.own_count} ${f.total_count}`,
      ),
      code = createHash("sha256")
        .update(scope.sort().join("\n"))
        .digest("hex")
        .slice(0, 8),
      agreed = confirm === code,
      command = {
        operation: agreed ? "delete" : "delete-preview",
        request: { folder_id },
      },
      gone = agreed
        ? await this.change<FolderImpact>(command)
        : ((await this.q.folders!.query(command, this.signal)) as FolderImpact),
      what = `${gone.folder_count} 个文件夹${gone.descendant_count ? `（它和下面的 ${gone.descendant_count} 个）` : ""}，里面有 ${gone.literature_count} 篇文献`,
      // Its name could say anything, so it stands apart from the tool's words.
      body = quote(now.path);
    return agreed
      ? { head: `删掉了：${what}。文献都还在库里。名字是：`, body }
      : {
          head: `还没有删。${confirm ? "确认码对不上：抄错了，或者上次说明之后这里变了。现在" : ""}会删掉 ${what}。文献都会留在库里，只是不再归在这里。id ${folder_id}，名字是：`,
          body,
          next: `删了不能恢复。先把上面的告诉使用者，他同意后再调用：${args({ do: "delete", folder: folder_id, confirm: code })}`,
        };
  }
}

/** The `folders` tool. */
export const manageFolders: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    () => {
      const { confirm } = input,
        given = confirm === true ? { ...input, confirm: "true" } : input;
      return new Folders(q, signal, host).work(
        takeArguments(FOLDERS_TOOL, given) as { [K in string]?: string },
      );
    },
    "服务器出错，不知道做成了没有。先用 folders 列出来看，没有做成再试；还不行就告诉使用者。",
  );
