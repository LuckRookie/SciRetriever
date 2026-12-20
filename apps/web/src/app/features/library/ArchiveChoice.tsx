import { SegmentedControl } from "../../components/index.js";
import { archiveWrite } from "../../data/archive.js";
import { createTask, type OperationContext } from "../../data/operations.js";
import {
  answeredTask,
  openPaperAction,
  paperSubject,
  trackTask,
} from "../../data/progress-tasks.js";
import { PARSE_DRAFT_NOTE, parseDraftTask } from "../intake/parse-draft.js";
import { UsageEstimate } from "../processing/UsageEstimate.js";

/**
 * “解析全文” from the library or the reader (page specs “连续选择与选择栏”):
 * the full processing by default, or only the unproofread full text the
 * batch page forms, which calls the parsing service and no model.
 */
const MODES = ["full", "draft"] as const;
export type ArchiveMode = (typeof MODES)[number];
const isMode = (value: string): value is ArchiveMode =>
  (MODES as readonly string[]).includes(value);

/**
 * What the full processing does, every step the estimate counts (2-B4):
 * parsing, then the proofread full text with its bibliography and tags,
 * then the reading layers, the translation and its alignment.
 */
const FULL_ARCHIVE_NOTE =
  "尚未解析的 PDF 先由解析服务读取版面与文字，已有解析结果将被复用。随后整理版面、逐页校订全文、补全书目与标签，再为全文分层、译为设置的译文语言，并将译文与原文逐段对应。解析以外的各步需调用模型。";

/** The primary button's action for the chosen way (design core rule 9). */
export const archiveAction = (mode: ArchiveMode) =>
  mode === "draft" ? "解析" : "解析全文";

export function ArchiveChoice({
  ids,
  mode,
  onChange,
}: {
  ids: readonly string[];
  mode: ArchiveMode;
  onChange: (mode: ArchiveMode) => void;
}) {
  return (
    <>
      <SegmentedControl
        label="处理方式"
        value={mode}
        onChange={(next) => {
          if (isMode(next)) onChange(next);
        }}
        items={[
          { id: "full", label: "完整处理" },
          { id: "draft", label: "只形成未校对的全文" },
        ]}
      />
      {mode === "full" ? (
        // The estimate for the whole task, said before it starts, as the
        // translation dialog does (ADR 0072). The draft calls no model.
        <UsageEstimate
          request={{
            kind: "archive",
            request: {
              selector: { kind: "literatures", literature_ids: [...ids] },
            },
          }}
        />
      ) : null}
      <p className="muted">
        {mode === "full" ? FULL_ARCHIVE_NOTE : PARSE_DRAFT_NOTE}
      </p>
    </>
  );
}

/** Submits the chosen way; the run goes on in “进行中”. */
export function startArchive(
  ctx: OperationContext,
  {
    mode,
    ids,
    idempotencyKey,
    label,
  }: {
    mode: ArchiveMode;
    ids: readonly string[];
    idempotencyKey: string;
    label: string | undefined;
  },
): Promise<string | null> {
  return trackTask(
    {
      ...paperSubject("解析全文", ids, label),
      stage: "排队中",
      kind: "parse",
      literatureIds: ids,
    },
    async () =>
      mode === "draft"
        ? createTask(
            ctx,
            parseDraftTask(idempotencyKey, {
              kind: "literatures",
              literature_ids: ids,
            }),
          )
        : answeredTask(
            await archiveWrite(ctx.api, "archive", {
              operation: "build",
              request: {
                schema_version: 2,
                selector: { kind: "literatures", literature_ids: ids },
                mode: "full",
                from_step: null,
                idempotency_key: idempotencyKey,
              },
            }),
          ),
    {
      noTask: "无待解析的文献",
      ending: () => ({
        result:
          mode === "draft"
            ? `已解析 ${ids.length.toLocaleString()} 篇`
            : "已解析全文",
        actions:
          ids.length === 1 && ids[0] !== undefined
            ? [openPaperAction(ids[0], "打开", { reader: "doc" })]
            : [],
      }),
    },
  );
}
