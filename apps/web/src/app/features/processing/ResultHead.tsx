import type { ProcessorCollection } from "@sciretriever/contracts";
import { Menu, useCopyDiagnostics } from "../../components/index.js";
import { shownOperatorName } from "../../data/operator-names.js";
import type { WebProcessorResult } from "../../data/processor-results.js";

const NAMES: Readonly<Record<string, string>> = {
  labels: "问答标注",
  summary: "文献总结",
  "knowledge-synthesis": "文献综合",
};

/**
 * A result's title, and “更多” beside it (2-B30): design core rule 8, the
 * spec, refs, coverage and provenance only through “复制诊断信息”, for a
 * problem report; the members that formed no result are counted below.
 */
export function ResultHead({
  collection,
  standalone,
}: {
  collection: ProcessorCollection | null;
  standalone: WebProcessorResult | null;
}) {
  const copy = useCopyDiagnostics();
  return (
    <div className="result-head">
      <h2 className="result-title">
        {collection
          ? shownOperatorName(collection.name)
          : (NAMES[String(standalone?.result.invocation.processor.id)] ??
            "记录提取")}
      </h2>
      <Menu
        label="更多"
        iconOnly
        items={[
          {
            id: "diagnostics",
            label: "复制诊断信息",
            onAction: () =>
              void copy(
                JSON.stringify(
                  collection ?? {
                    ref: standalone?.ref,
                    invocation: standalone?.result.invocation,
                    coverage: standalone?.result.coverage,
                    provenance: standalone?.result.provenance,
                  },
                  null,
                  2,
                ),
              ),
          },
        ]}
      />
    </div>
  );
}
