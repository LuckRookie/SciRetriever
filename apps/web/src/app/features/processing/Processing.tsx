import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseProcessorReads } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Section,
  Skeleton,
  SegmentedControl,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { navigate, useUrlState } from "../../data/url.js";
import { record } from "../../data/wire.js";
import { useShell } from "../../shell/context.js";
import { processorName, sectionRoleNames } from "../../strings.js";
import { processingError } from "./form.js";
import {
  OPERATORS,
  RunOperatorDialog,
  type Operator,
  type OperatorScope,
} from "./RunOperator.js";
import { ProcessingHeader } from "./ProcessingPage.js";
import "./processing.css";
const Results = lazy(() => import("./Results.js"));
const ResultList = lazy(() =>
  import("./Results.js").then((module) => ({ default: module.ResultList })),
);

/** Operators: run records and results first, the operator catalogue second. */
export default function Processing() {
  const route = useUrlState(),
    api = useApi(),
    shell = useShell(),
    canCreate = api.kind === "workspace";
  // The former 规范与交付 address (`tools=delivery`) lands on the catalogue.
  const tab = route.parameters.get("tab"),
    part =
      route.parameters.get("tools") === "delivery" || tab === "operators"
        ? "operators"
        : tab === "results"
          ? "results"
          : "runs";
  const opened =
    route.parameters.has("collection") || route.parameters.has("result");
  // Older links still arrive with a fixed snapshot or the library selection.
  const snapshot = route.parameters.get("snapshot"),
    processor = route.parameters.get("processor");
  const [dialog, setDialog] = useState<{
    fixed?: { scope: OperatorScope; label: string };
    operator?: Operator;
  } | null>(() =>
    !canCreate
      ? null
      : snapshot
        ? {
            fixed: {
              scope: { kind: "snapshot", id: snapshot },
              label: "所选快照",
            },
            ...(processor ? { operator: processor as Operator } : {}),
          }
        : route.parameters.get("scope") === "selection" && shell.selected.size
          ? {
              fixed: {
                scope: { kind: "literatures", ids: [...shell.selected] },
                label: `已选 ${shell.selected.size} 篇`,
              },
            }
          : null,
  );
  return (
    <section className="feature-page processing-page">
      <ProcessingHeader
        tab="ext"
        action={
          canCreate ? (
            <Button variant="primary" onPress={() => setDialog({})}>
              运行算子
            </Button>
          ) : undefined
        }
      />
      <SegmentedControl
        label="算子分区"
        value={part}
        onChange={(value) =>
          navigate({
            view: "ext",
            result: null,
            resultHash: null,
            collection: null,
            snapshot: null,
            processor: null,
            scope: null,
            results: value === "runs" ? "all" : null,
            tab: value === "runs" ? null : value,
            tools: null,
            words: null,
          })
        }
        items={[
          { id: "runs", label: "运行记录" },
          { id: "results", label: "算子结果" },
          { id: "operators", label: "内置算子" },
        ]}
      >
        <Suspense fallback={<Skeleton />}>
          {part === "operators" ? (
            <OperatorCatalog
              canCreate={canCreate}
              onRun={(operator) => setDialog({ operator })}
            />
          ) : part === "results" && !opened ? (
            <ResultList />
          ) : (
            <Results />
          )}
        </Suspense>
      </SegmentedControl>
      {dialog ? (
        <RunOperatorDialog
          {...(dialog.fixed ? { fixed: dialog.fixed } : {})}
          {...(dialog.operator ? { initialOperator: dialog.operator } : {})}
          onClose={() => {
            setDialog(null);
            if (snapshot || route.parameters.has("scope"))
              navigate(
                { snapshot: null, processor: null, scope: null },
                { replace: true },
              );
          }}
        />
      ) : null}
    </section>
  );
}
function OperatorCatalog({
  canCreate,
  onRun,
}: {
  canCreate: boolean;
  onRun: (operator: Operator) => void;
}) {
  const api = useApi();
  const registry = useQuery({
    queryKey: ["processors"],
    queryFn: ({ signal }) =>
      api.processors("list", {}, signal).then((v) => {
        if (!Array.isArray(v.result)) throw new Error("算子注册表无效");
        return v.result.map((raw) => record(raw, "processor"));
      }),
  });
  return (
    <Section
      title="内置算子"
      description="每个算子读取与产出的内容由算子定义决定；运行时仅需选择范围并填写规范。"
    >
      {registry.isPending ? <Skeleton rows={3} /> : null}
      {registry.error ? (
        <ErrorNotice message={processingError(registry.error)} />
      ) : null}
      <ul className="operator-catalog">
        {OPERATORS.map((operator) => {
          const entry = registry.data?.find((p) => p.id === operator.id);
          const reads = entry?.reads ? parseProcessorReads(entry.reads) : null;
          return (
            <li key={operator.id}>
              <div>
                <h3>{processorName(operator.id)}</h3>
                <p>{operator.description}</p>
                <p className="operator-catalog-meta">
                  {entry ? `版本 ${String(entry.version)}` : "当前服务不可用"}
                  {reads
                    ? ` · 读取${
                        {
                          main: "正文",
                          supplementary: "补充材料",
                          all: "正文与补充材料",
                        }[reads.parts]
                      } · ${
                        reads.roles === "all"
                          ? "全部章节"
                          : reads.roles
                              .map((r) => sectionRoleNames[r] ?? "其他章节")
                              .join("、")
                      }`
                    : ""}
                </p>
              </div>
              {canCreate ? (
                <Button isDisabled={!entry} onPress={() => onRun(operator.id)}>
                  运行
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
