import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  TRANSLATION_DEFAULT_LANGUAGE,
  type IntakeBatchId,
  type LibraryQuery,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { Button, Dialog, SegmentedControl } from "../../components/index.js";
import { archiveWrite } from "../../data/archive.js";
import { emptyQuery } from "../../data/library.js";
import { createTask } from "../../data/operations.js";
import type { ProgressAction, ProgressStart } from "../../data/progress.js";
import {
  answeredTask,
  openPaperAction,
  paperSubject,
  trackTask,
} from "../../data/progress-tasks.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { randomId } from "../../../browser-platform.js";
import {
  UsageEstimate,
  useUsageEstimate,
} from "../processing/UsageEstimate.js";
import {
  languageName,
  translationLanguage,
} from "../reader/input/translation-language.js";
import "./archive-dialog.css";

/**
 * “解析全文” (page specs “连续选择与选择栏”; ADR 0089), the one dialog for the
 * library, the batch page and the reader: which of three ways, what it does
 * and costs. The run goes on in “进行中”.
 */
const MODES = ["translate", "proofread", "parse"] as const;
export type ArchiveMode = (typeof MODES)[number];
const isMode = (value: string): value is ArchiveMode =>
  (MODES as readonly string[]).includes(value);
/** Each way by its name: the choice and, with how many, the button. */
const NAMES: Readonly<Record<ArchiveMode, string>> = {
  translate: "解析并翻译",
  proofread: "解析并校对",
  parse: "只解析",
};
const describe = (mode: ArchiveMode, language: TranslationLanguage) =>
  ({
    translate: `解析后直接译为${languageName(language)}，一般一篇一分钟左右。译自未校对的全文，需要引用时可再校对。`,
    proofread:
      "同样先给出译文，再逐页对照 PDF 校对，补全书目与标签，生成概览与脉络。一篇约需十几分钟。",
    parse:
      "只形成未校对的全文，不翻译、不校对，不调用模型。解析服务可能另行计费。",
  })[mode];
/** What a finished run of each way says. */
const DONE: Readonly<Record<ArchiveMode, string>> = {
  translate: "已译完",
  proofread: "已校对",
  parse: "已解析",
};

/** The papers it works on: named ones, or a batch's with something left to do. */
type ArchiveScope =
  | {
      readonly kind: "literatures";
      readonly ids: readonly string[];
      /** The one paper's name for “进行中” (“《题名》”). */
      readonly label?: string | undefined;
    }
  | {
      readonly kind: "batch";
      readonly query: LibraryQuery;
      readonly label: string;
      /** Those not parsed yet: what parsing alone does. */
      readonly unparsed: number;
      /** Those with a PDF: what proofreading does, less the finished ones. */
      readonly withPdf: number;
      /** “查看” on the finished item. */
      readonly open: () => void;
    };

/** The papers of a batch that have a PDF. */
export const batchScope = (
  batch: {
    readonly batch_id: IntakeBatchId;
    readonly label: string;
    readonly estimates: { readonly parse: number };
    readonly full_text: { readonly obtained: number };
  },
  open: () => void,
): ArchiveScope => ({
  kind: "batch",
  query: { ...emptyQuery(), intake_batch_ids: [batch.batch_id] },
  label: batch.label,
  unparsed: batch.estimates.parse,
  withPdf: batch.full_text.obtained,
  open,
});
/** One scope in the two shapes the operations take it. */
function selectorsOf(scope: ArchiveScope, ids: readonly string[]) {
  if (scope.kind === "literatures") {
    const named = { kind: "literatures", literature_ids: ids };
    return { parse: named, archive: named };
  }
  const { query } = scope;
  return {
    parse: { kind: "query", query, sort: "intake-desc", limit: null },
    archive: { kind: "query", query },
  };
}

/**
 * What to ask for the expected use, said before it starts, as the
 * translation dialog does (ADR 0072). Parsing alone calls no model.
 */
const expectedUse = (
  mode: ArchiveMode,
  parse: unknown,
  archive: unknown,
  translate: object,
) =>
  mode === "translate"
    ? {
        kind: "parse-documents",
        request: { selector: parse, ...translate },
      }
    : mode === "proofread"
      ? { kind: "archive", request: { selector: archive } }
      : null;

/** What a batch's counted papers still lack, and that none does. */
const LEFT: Readonly<Record<ArchiveMode, string>> = {
  translate: "尚无译文",
  proofread: "尚未校对完",
  parse: "尚未解析",
};
const NOTHING_LEFT: Readonly<Record<ArchiveMode, string>> = {
  translate: "本批次无待解析或翻译的文献",
  proofread: "本批次无待解析或校对的文献",
  parse: "本批次无待解析的 PDF",
};
/**
 * How many papers of a batch a way still works on, by its estimate. The one
 * of proofreading counts every paper, without a PDF too, and the finished.
 */
function leftToDo(
  mode: ArchiveMode,
  estimate: Readonly<Record<string, unknown>> | undefined,
  withPdf: number,
): number | null {
  const value = mode === "translate" ? estimate?.count : estimate?.reused_count;
  if (typeof value !== "number") return null;
  return mode === "translate" ? value : Math.max(0, withPdf - value);
}

export function ArchiveDialog({
  scope,
  initial = "translate",
  onClose,
}: {
  scope: ArchiveScope;
  /** The way chosen first: “校对全文” opens on 解析并校对. */
  initial?: ArchiveMode;
  onClose: () => void;
}) {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const [key] = useState(randomId),
    [mode, setMode] = useState(initial);
  // The language this reader reads translations in (ADR 0072).
  const language = translationLanguage.get() ?? TRANSLATION_DEFAULT_LANGUAGE;
  const ids = useMemo(
    () => (scope.kind === "literatures" ? [...new Set(scope.ids)] : []),
    [scope],
  );
  const { parse: parseSelector, archive: archiveSelector } = selectorsOf(
    scope,
    ids,
  );
  const translate =
    mode === "translate" ? { translate: { target_language: language } } : {};
  const estimated = expectedUse(
    mode,
    parseSelector,
    archiveSelector,
    translate,
  );
  // How many of a batch are left to translate or proofread, only the
  // estimate says; null until it is read.
  const asked = scope.kind === "batch" && mode !== "parse",
    estimate = useUsageEstimate(asked ? estimated : null).data;
  const count =
    scope.kind === "literatures"
      ? ids.length
      : mode === "parse"
        ? scope.unparsed
        : leftToDo(mode, estimate, scope.withPdf);
  const papers = count === null ? "" : ` ${count.toLocaleString()} 篇`;
  const refusal =
    scope.kind === "literatures" && (!ids.length || ids.length > 1000)
      ? "一次可选 1–1,000 篇文献"
      : count !== 0
        ? undefined
        : NOTHING_LEFT[mode];

  const start = () => {
    const changed = () => {
      for (const queryKey of [["tasks"], ["library"], ["literature"]])
        void queries.invalidateQueries({ queryKey });
    };
    const subject: Pick<ProgressStart, "title" | "paper"> =
      scope.kind === "literatures"
        ? paperSubject("解析全文", ids, scope.label)
        : { title: `解析全文${papers && ` ·${papers}`}` };
    const only = ids.length === 1 ? ids[0]! : null;
    const actions: readonly ProgressAction[] =
      scope.kind === "batch"
        ? [{ label: "查看", run: scope.open }]
        : only
          ? [openPaperAction(only, "打开", { reader: "doc" })]
          : [];
    void trackTask(
      { ...subject, stage: "排队中", kind: "parse", literatureIds: ids },
      async () =>
        mode === "proofread"
          ? answeredTask(
              await archiveWrite(api, "archive", {
                operation: "build",
                request: {
                  schema_version: 2,
                  selector: archiveSelector,
                  mode: "full",
                  from_step: null,
                  idempotency_key: key,
                },
              }),
            )
          : createTask(
              {
                api,
                signal: new AbortController().signal,
                notify: shell.notify,
                onTasksChanged: () =>
                  void queries.invalidateQueries({ queryKey: ["tasks"] }),
              },
              {
                kind: "parse-documents",
                idempotency_key: key,
                selector: parseSelector,
                ...translate,
              },
            ),
      {
        noTask: "无待处理的文献",
        ending: () => ({
          result: only ? DONE[mode] : `${DONE[mode]}${papers}`,
          actions,
        }),
      },
    )
      .then(changed)
      // A refused start is said on its item in “进行中”.
      .catch(() => undefined);
    onClose();
  };
  return (
    <Dialog
      title="解析全文"
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button onPress={onClose}>取消</Button>
          <Button variant="primary" disabledReason={refusal} onPress={start}>
            {/* Design core rule 9: the action and how many. */}
            {`${NAMES[mode]}${papers}`}
          </Button>
        </>
      }
    >
      <p>
        {scope.kind === "literatures"
          ? `范围已固定：${ids.length.toLocaleString()} 篇文献。`
          : `批次：${scope.label}${papers && `，其中${papers}有 PDF、${LEFT[mode]}`}。`}
      </p>
      <div className="archive-way">
        <SegmentedControl
          label="处理方式"
          value={mode}
          onChange={(next) => {
            if (isMode(next)) setMode(next);
          }}
          items={MODES.map((id) => ({ id, label: NAMES[id] }))}
        />
        <p className="muted">{describe(mode, language)}</p>
      </div>
      {refusal ? null : <UsageEstimate request={estimated} />}
    </Dialog>
  );
}
