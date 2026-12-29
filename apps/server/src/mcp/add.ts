import { setTimeout as delay } from "node:timers/promises";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  detectBibliographyFormat,
  IMPORT_LIMITS,
} from "@sciretriever/contracts";
import { decodeBibliography } from "../literature/bibliography-import.js";
import {
  listField,
  ReadProblem,
  takeArguments,
  textField as text,
} from "./agent-arguments.js";
import { createLogger } from "../logging/index.js";
import { clueDois } from "../literature/import-clues.js";
import { inWords, lines as joined, type AgentWork } from "./agent-tool.js";
import { folderNamed } from "./find/names.js";
import { batchAnswer, batchEnded } from "./jobs/batch.js";
import { codeWords } from "./jobs/words.js";
import { identifiersIn } from "./read/find.js";

/** As long as an agent should stand and wait; after that it is a job. */
const WAIT_MS = 8_000;
/** Characters of `file_text`; a longer file is sent by the script. */
const FILE_TEXT = 786_432;
export const ADD_TOOL: Tool = {
  name: "add",
  description:
    "Add papers, bibliography only: by DOI, arXiv id, PMID, URL or title, which asks the bibliographic sources, or from the text of a BibTeX, RIS, EndNote, NoteExpress or CSL-JSON file. For PDFs or a file over 700 KB, set upload to get the command that sends them. Never adds a paper twice. Tells what became of each line; if a title fits several, let the person choose. If it takes long, look with jobs.",
  inputSchema: {
    type: "object",
    properties: {
      lines: listField(IMPORT_LIMITS.lookup_lines, 2_000, "One paper each.", 0),
      file_text: text(FILE_TEXT, "The whole text of one file."),
      upload: { type: "boolean", description: "For files on a computer." },
      folder: text(
        1_000,
        "Name, path or id of an existing folder to put them in.",
      ),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

/**
 * One DOI a line: what more there is in a line goes to the end, so that the
 * lines keep the numbers they came with.
 */
function oneEach(given: readonly string[]) {
  const more: string[] = [],
    told: string[] = [],
    kept = given.map((line, at) => {
      const [first, ...others] = clueDois(line).map((doi) => doi.value),
        named = identifiersIn(line)[0]?.[0];
      if (!first && named) return `${named.namespace}:${named.value}`;
      if (!first || !others.length) return line;
      const from = given.length + more.length + 1;
      more.push(...others);
      told.push(
        `第 ${at + 1} 行里有 ${others.length + 1} 个 DOI，分开加：第一个还是第 ${at + 1} 行，其余的是第 ${others.map((_, i) => from + i).join("、")} 行。`,
      );
      return first;
    });
  return { wanted: [...kept, ...more], told: told.slice(0, 20).join("\n") };
}
const logger = createLogger("mcp-add");
/** Why it stopped, in words; what has none goes to the log as it is. */
function problem(error: unknown) {
  const words = codeWords(String((error as { code?: unknown } | null)?.code));
  if (!words) logger.error("Add failed", { error: String(error) });
  return `${(words ?? ["服务器出错", "过一会儿再试一次；还不行就告诉使用者"]).join("，")}。`;
}
const uploading = (folder: string | undefined) => ({
  head: [
    "文件不经过 MCP。在文件所在的电脑上，用 SciRetriever Skill 自带的脚本交：",
    `python3 "$SKILL_DIR/scripts/import_files.py"${folder ? ` --folder ${folder}` : ""} <文件或文件夹>...`,
    "- SKILL_DIR 是 Skill 的目录；Windows 上用 py -3。地址和钥匙它自己从连接设置里读，不要写进命令。",
    "- 还没有装 Skill：照 <文献库地址>/agent/install.md 先装，地址就是这个 MCP 的地址去掉 /mcp。",
    "- PDF 的大小没有上限，页数最多 10,000；BibTeX、RIS 等导出文件每个最大 7 MB。文件夹会整个找一遍，并照样建成文件夹。",
    "- PDF 认得出是库里哪一篇，就补给那一篇；认不出、又知道是哪一篇的，照 Skill 的 import.md 里“给库里已有的文献补 PDF”交。",
  ].join("\n"),
  next: "跑完它会写出加了哪几篇；中断了就原样再跑一次。",
});

/** The `add` tool. */
export const addPapers: AgentWork = (q, input, signal, host) =>
  inWords(
    q,
    signal,
    async () => {
      if (String(input.file_text ?? "").length > FILE_TEXT)
        throw new ReadProblem(
          "file_text 太长，最多 786,432 个字符，什么都没有加。改用 upload: true，把文件交上来。",
        );
      const given = takeArguments(ADD_TOOL, input, true) as {
          readonly lines?: readonly string[];
          readonly file_text?: string;
          readonly upload?: true;
          readonly folder?: string;
        },
        { file_text: file, upload, folder } = given,
        { wanted, told } = oneEach(
          (given.lines ?? []).flatMap((line) => line.split("\n")),
        ),
        rows = wanted.filter((line) => line.trim()).length,
        ways = [rows, file, upload].filter(Boolean).length;
      if (!host.maintenance)
        throw new ReadProblem(
          "这个 MCP 是以只读方式启动的，不能加文献。请使用者在网页上加，或在启动命令里加上 --maintenance 再连接。",
        );
      if (ways !== 1)
        throw new ReadProblem(
          `lines、file_text、upload 一次只写一个，${rows || file ? "分几次加" : "现在都没有写"}。什么都没有加。`,
        );
      if (rows > IMPORT_LIMITS.lookup_lines)
        throw new ReadProblem(
          `一次最多 ${IMPORT_LIMITS.lookup_lines} 行，收到 ${rows} 行${told ? "（一行里有几个 DOI 的，一个算一行）" : ""}，什么都没有加。分几次加。`,
        );
      const format = file ? detectBibliographyFormat(null, file) : "lookup";
      if (
        !format ||
        (file &&
          format !== "lookup" &&
          !decodeBibliography(Buffer.from(file), format).items.some(
            (item) => item.observation,
          ))
      )
        throw new ReadProblem(
          "file_text 里一条书目也读不出来，什么都没有加。它要是 BibTeX、RIS、EndNote、NoteExpress 或 CSL-JSON 文件的全文；DOI 和标题写进 lines。",
        );
      const place = folder ? await folderNamed(q, folder, signal) : undefined;
      if (upload) return uploading(place?.folder_id);
      const { importSessions: sessions } = await host.application();
      signal.throwIfAborted();
      let failed: unknown;
      const nothing = (error: unknown): never => {
        throw new ReadProblem(`一篇都没有加进来：${problem(error)}`);
      };
      const { batch_id: id } = await sessions
        .create(
          {
            ...{ format, source: null, scope: "add", metadata_only: !!file },
            folder_ids: place ? [place.folder_id] : [],
          },
          { kind: "local", origin: "mcp" },
        )
        .catch(nothing);
      // From here it goes on by itself, whether or not anyone waits.
      void (async () => {
        await sessions.putData(
          ...([id, 0] as const),
          file ?? wanted.join("\n"),
        );
        await sessions.preview(id);
      })().catch(async (error: unknown) => {
        // Before it is cancelled: that is not why it ended.
        failed = error;
        await sessions.cancel(id).catch(() => undefined);
      });
      const until = Date.now() + (host.patience ?? WAIT_MS);
      while (
        !failed &&
        !signal.aborted &&
        Date.now() < until &&
        !batchEnded(await sessions.status(id))
      )
        await delay(100);
      if (failed && !(await sessions.status(id)).counts.hits) nothing(failed);
      const answer = await batchAnswer(
        q,
        host,
        new AbortController().signal,
        id,
        0,
        Infinity,
      );
      return {
        ...answer,
        head: joined([
          !!failed && `中途停下了：${problem(failed)}`,
          told,
          answer.head,
        ]),
      };
    },
    "服务器出错，不知道加进去了没有。先用 jobs 看最近的一次，再决定要不要再加；还不行就告诉使用者。",
  );
