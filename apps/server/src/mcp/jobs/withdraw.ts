import type {
  IntakeBatch,
  IntakeWithdrawalCounts,
  IntakeWithdrawalReason,
} from "@sciretriever/contracts";
import { recordOperation } from "../../application/operations.js";
import { ReadProblem } from "../agent-arguments.js";
import { clip, codeOf, lines, type AgentHost } from "../agent-tool.js";
import { args, named, said, type Answer } from "../read/voice.js";

const LISTED = 20;
/** Why a paper that came with an import stays when it is taken back. */
const STAYS: Readonly<Record<IntakeWithdrawalReason, string>> = {
  "pre-existing": "本来就在库里",
  "hit-by-later-batch": "后来别的导入里也有",
  "folder-changed": "在别的文件夹里",
  annotated: "有笔记、划线或后来加的附件",
  opened: "已经打开读过",
  processed: "解析、打过标签或加工过",
  "metadata-edited": "书目被人改过",
  "identity-merged": "和别的文献合并过",
};
const REFUSED: Readonly<Record<string, string>> = {
  "intake-batch-busy":
    "没有做：还有任务在处理这次加进来的文献。用 jobs 看，等它结束或先取消，再撤回。",
  "intake-batch-state":
    "没有做：它现在的状态不能这样做，可能刚刚变了。用 jobs 再看一次。",
};
const counted = (n: IntakeWithdrawalCounts) =>
  [
    `${n.literatures} 篇文献`,
    n.folders && `${n.folders} 个文件夹`,
    n.folder_members && `${n.folder_members} 处文件夹归属`,
    n.marks && `${n.marks} 处划线`,
  ]
    .filter(Boolean)
    .join("、");

/**
 * Takes back what an import added, or puts it back. What the person has used
 * since stays, so the first call only tells what would go and what would not.
 */
export async function takeBack(
  host: AgentHost,
  { batch_id, state }: IntakeBatch,
  doing: "withdraw" | "restore",
  confirm: string | undefined,
): Promise<Answer> {
  const job = String(batch_id),
    { database, importSessions } = await host.application();
  if (doing === "restore" ? state !== "withdrawn" : state === "withdrawn")
    throw new ReadProblem(
      doing === "restore"
        ? '没有做：它没有被撤回，不用恢复。单独恢复删掉的文献用 organize 的 status: "restore"。'
        : `没有做：它已经撤回了。要恢复：${args({ job, do: "restore" })}。`,
    );
  try {
    if (doing === "restore") {
      const { restoration } = await recordOperation(
        database,
        "intake-batch-restore",
        { batch_id: job },
        () => importSessions.restore(job),
      );
      return {
        head: `恢复了：${"restore" in restoration ? counted(restoration.restore) : ""}。`,
      };
    }
    const { withdrawal } = await importSessions.withdrawalPreview(job),
      { remove, keep, kept_items, registered } = withdrawal,
      code = codeOf([job, JSON.stringify([remove, keep, registered])]),
      why = Object.entries(keep.by_reason).map(
        ([reason, n]) =>
          `- ${n} 篇：${STAYS[reason as IntakeWithdrawalReason]}。`,
      );
    if (!remove.literatures && !remove.folders && !remove.folder_members)
      throw new ReadProblem(
        lines([
          "没有做：这次加进来的都不能撤回，因为：",
          ...why,
          '仍要删掉其中几篇，用 organize 的 status: "trash"。',
        ]),
      );
    if (confirm === code) {
      const done = (
        await recordOperation(
          database,
          "intake-batch-withdraw",
          { batch_id: job },
          () => importSessions.withdraw(job),
        )
      ).withdrawal;
      return {
        head: `撤回了：${"remove" in done ? counted(done.remove) : ""}${done.keep.literatures ? `；留下 ${done.keep.literatures} 篇` : ""}。`,
        next: `可以整个恢复：${args({ job, do: "restore" })}`,
      };
    }
    return {
      head: lines([
        `还没有撤回。${confirm ? "确认码对不上：抄错了，或者上次说明之后有变化。现在" : ""}会拿掉这次加进来的 ${counted(remove)}，以后可以整个恢复。`,
        !registered && "这次导入比较早，它建的文件夹和划线认不出来，不会撤回。",
        keep.literatures > 0 &&
          `留下 ${keep.literatures} 篇，因为（一篇可以有几个原因）：`,
        ...(keep.literatures ? why : []),
      ]),
      body: lines([
        ...kept_items
          .slice(0, LISTED)
          .flatMap(({ literature_id, title }) => [
            said(`留下：id ${literature_id}`),
            clip(named(title ?? "（没有标题）"), 200),
          ]),
        kept_items.length > LISTED && said("其余的没有列出。"),
      ]),
      next: `先把上面的告诉使用者，他同意后再调用：${args({ job, do: "withdraw", confirm: code })}`,
    };
  } catch (error) {
    const code = String((error as { code?: unknown } | null)?.code);
    if (Object.hasOwn(REFUSED, code)) throw new ReadProblem(REFUSED[code]!);
    throw error;
  }
}
