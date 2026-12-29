import type { IntakeBatchSummary } from "@sciretriever/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Button, OutcomeRow, RichTitle } from "../../components/index.js";
import { initiator, intakeRoute } from "../../data/imports.js";
import { unmatchedTexts } from "../../data/intake-lookup.js";
import {
  batchLine,
  isUnderWay,
  takenIn,
  unmatchedLines,
} from "../../data/intake-result.js";
import { metadataTitleParts } from "../../data/library.js";
import { elapsedText, isEnded, useProgress } from "../../data/progress.js";
import { useApi } from "../../data/query.js";
import { addressOf, navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import { localTime, shortTime } from "../../strings.js";
import { titleText } from "../../../reading/title.js";
import { openBatch, useFolders } from "../library/Folders.js";

/** “到「自由能预测」”, more folders counted; nothing for a folder deleted. */
function useWhere(ids: readonly string[]): string | undefined {
  const items = useFolders().data?.items;
  const names = ids.flatMap(
    (id) => items?.find((item) => item.folder_id === id)?.name ?? [],
  );
  if (!names.length) return undefined;
  return `到「${names[0]}」${names.length > 1 ? `等 ${names.length} 个文件夹` : ""}`;
}

/**
 * A batch in a list (page specs “添加文献 · 最近添加”, “批次记录”): its name
 * opens the batch page; its buttons are only those that apply, 取消 and 停止
 * asked once. `onAmend` gets the lines not recognized, to be written again.
 */
export function BatchRow({
  batch,
  fresh = false,
  onAmend,
}: {
  batch: IntakeBatchSummary;
  fresh?: boolean;
  onAmend: (lines: readonly string[]) => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  // This page sending the batch's files knows how far it is.
  const own = useProgress().items.find(
    (item) => item.batch === batch.batch_id && !isEnded(item),
  );
  const line = batchLine(batch, { here: !!own, sent: own?.count ?? null });
  const { phase } = line;
  const running = isUnderWay(line);
  const now = useNow(running);
  const where = useWhere(batch.folder_ids);
  const title = line.literature ? metadataTitleParts(line.name) : [line.name];
  const label = titleText(title);
  const unmatched = unmatchedLines(batch);
  const { pathname, search } = addressOf({ session: batch.batch_id });
  const stops = phase === "importing" || phase === "discovering";
  const cancel = async () => {
    await api.call(intakeRoute(batch.batch_id, "cancel"), {});
    void queries.invalidateQueries({ queryKey: ["library"] });
  };
  return (
    <OutcomeRow
      item={batch.batch_id}
      name={<RichTitle parts={title} />}
      label={label}
      literature={line.literature}
      tail={line.tail}
      note={line.note ?? where}
      href={`${pathname}${search}`}
      onOpen={() => navigate({ session: batch.batch_id })}
      result={line.result}
      problem={line.problem}
      aside={line.aside}
      progress={line.progress}
      by={batch.kind === "legacy" ? "" : initiator(batch)}
      at={
        running
          ? elapsedText(now - Date.parse(batch.created_at))
          : shortTime(batch.created_at)
      }
      atTitle={localTime(batch.created_at)}
      fresh={fresh}
      actions={
        <>
          {running || (phase === "interrupted" && !batch.finished_at) ? (
            <Button
              variant="text"
              size="compact"
              aria-label={`${stops ? "停止" : "取消"}：${label}`}
              confirm={
                stops
                  ? {
                      title: "停止此批次？",
                      description: "已入库的文献保留，其余不再入库。",
                      scope: label,
                      confirmLabel: "停止",
                    }
                  : {
                      title: "取消本次导入？",
                      description:
                        "已上传的文件将删除，文献库中不保留任何内容。",
                      scope: label,
                      confirmLabel: "取消导入",
                    }
              }
              onPress={cancel}
            >
              {stops ? "停止" : "取消"}
            </Button>
          ) : null}
          {unmatched > 0 ? (
            <Button
              variant="text"
              size="compact"
              onPress={async () =>
                onAmend(await unmatchedTexts(api, batch.batch_id))
              }
            >
              {`修改 ${unmatched.toLocaleString()} 行`}
            </Button>
          ) : null}
          {takenIn(batch) > 0 ? (
            <Button
              variant="text"
              size="compact"
              aria-label={`在文献库查看：${label}`}
              onPress={() => openBatch(batch.batch_id)}
            >
              查看
            </Button>
          ) : null}
        </>
      }
    />
  );
}
