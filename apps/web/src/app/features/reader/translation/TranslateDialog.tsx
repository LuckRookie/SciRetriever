import { useMutation, useQuery } from "@tanstack/react-query";
import type { TranslationLanguage } from "@sciretriever/contracts";
import { Button, Dialog, TechDetails } from "../../../components/index.js";
import { archiveQuery, archiveWrite } from "../../../data/archive.js";
import { useApi } from "../../../data/query.js";
import { record } from "../../../data/wire.js";
import { errorMessage } from "../../../strings.js";
import { languageName } from "../input/translation-language.js";
import {
  answeredTask,
  openPaperAction,
  trackTask,
} from "../../../data/progress-tasks.js";

const refusals: Readonly<Record<string, string>> = {
  "translation-needs-proofread": "本文献尚无已校对的全文，请先解析全文。",
  "archive-busy": "全文正在解析，完成后即可翻译。",
};
const numbers = (range: unknown) =>
  range && typeof range === "object" && "median" in range && "p90" in range
    ? [range.median, range.p90]
        .map((n) => Number(n).toLocaleString())
        .filter((n, i, all) => i === 0 || n !== all[0])
        .join("–")
    : null;

/**
 * Translates one paper into a language on request (ADR 0072): the same kind
 * of confirmation as 解析全文, with the model's expected use, then a task.
 */
export function TranslateDialog({
  literatureId,
  title,
  language,
  onClose,
  onStarted,
}: {
  literatureId: string;
  /** The paper's title, for its item in “进行中”. */
  title: string;
  language: TranslationLanguage;
  onClose: () => void;
  onStarted: (outcome: "queued" | "skipped") => void;
}) {
  const api = useApi(),
    name = languageName(language),
    request = { literature_id: literatureId, target_language: language };
  const estimate = useQuery({
    queryKey: ["translate-estimate", literatureId, language],
    retry: false,
    queryFn: async ({ signal }) =>
      record(
        await archiveQuery(
          api,
          "usage-estimate",
          { kind: "document-translate", request },
          signal,
        ),
        "estimate",
      ),
  });
  const refusal =
    typeof estimate.data?.refusal === "string"
      ? (refusals[estimate.data.refusal] ?? "本文献暂时无法翻译。")
      : null;
  const total =
    estimate.data && typeof estimate.data.total === "object"
      ? (estimate.data.total as Record<string, unknown>)
      : null;
  const skipped =
    estimate.data?.state === "complete" ||
    estimate.data?.state === "same-language";
  // The task is followed in “进行中” to its end (page specs “进行中”); the
  // job the answer names is kept for it.
  const start = useMutation({
    mutationFn: async () => {
      let outcome: "queued" | "skipped" = "queued";
      await trackTask(
        {
          title: `翻译成${name} · ${title}`,
          stage: "排队",
          kind: "translate",
          literatureIds: [literatureId],
        },
        async () => {
          const result = record(
            await archiveWrite(api, "document-translate", request),
            "result",
          );
          if (result.outcome === "skipped") outcome = "skipped";
          return answeredTask(result);
        },
        {
          noTask: `已有${name}译文`,
          ending: () => ({
            result: `已翻译成${name}`,
            actions: [openPaperAction(literatureId, "打开", { reader: "doc" })],
          }),
        },
      );
      return outcome;
    },
    onSuccess: (outcome) => onStarted(outcome),
  });
  return (
    <Dialog
      title={`翻译为${name}`}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button variant="secondary" onPress={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            isDisabled={!!refusal || skipped || estimate.isPending}
            isPending={start.isPending}
            onPress={() => start.mutate()}
          >
            {`翻译为${name}`}
          </Button>
        </>
      }
    >
      <p>
        只翻译本文献的全文，不重做其他步骤；将调用模型。完成后“译”显示{name}
        译文。
      </p>
      {refusal ? <p className="ui-description">{refusal}</p> : null}
      {skipped ? (
        <p className="ui-description">{`本文献已有${name}译文。`}</p>
      ) : null}
      {start.error ? (
        <p className="ui-description" role="alert">
          {errorMessage(start.error)}
        </p>
      ) : null}
      {estimate.data && !refusal && !skipped ? (
        <TechDetails title="技术详情：预计用量">
          <p>
            {[
              numbers(total?.calls) && `模型调用 ${numbers(total?.calls)} 次`,
              numbers(total?.input_tokens) &&
                `输入约 ${numbers(total?.input_tokens)} token`,
              numbers(total?.output_tokens) &&
                `输出约 ${numbers(total?.output_tokens)} token`,
            ]
              .filter(Boolean)
              .join(" · ") || "尚无同类历史记录，将在执行时核算。"}
          </p>
        </TechDetails>
      ) : null}
    </Dialog>
  );
}
