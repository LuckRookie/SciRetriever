import type { ProcessorOutcomeCounts } from "@sciretriever/contracts";
import { Badge, Disclosure } from "../../components/index.js";
import { archiveStrings } from "../../strings.js";
export function ResultState({
  outcomes,
  freshness,
}: {
  outcomes: ProcessorOutcomeCounts | null;
  freshness: { state: "current" | "stale"; reasons: readonly unknown[] };
}) {
  return (
    <section aria-label="结果覆盖与版本">
      <div className="archive-inline-actions result-state-row">
        <Badge status={freshness.state === "stale" ? "stale" : "completed"}>
          {freshness.state === "stale" ? "已过时" : "当前版本"}
        </Badge>
        {outcomes ? (
          Object.entries(archiveStrings.outcomes).map(([key, label]) => (
            <span key={key}>
              {label} {outcomes[key as keyof ProcessorOutcomeCounts]} 篇
            </span>
          ))
        ) : (
          <span>旧方法结果未保存按篇计数</span>
        )}
      </div>
      {freshness.state === "stale" ? (
        <Disclosure title={`过时原因 · ${freshness.reasons.length}`}>
          <ul>
            {freshness.reasons.map((reason, index) => {
              const r =
                reason && typeof reason === "object"
                  ? (reason as Record<string, unknown>)
                  : {};
              return (
                <li key={index}>
                  {r.kind === "description-version-changed"
                    ? "所用的书目或标签已变化"
                    : "所读取部分的内容或章节角色已变化"}
                </li>
              );
            })}
          </ul>
          <p>现有结果仍保留。请选择当前文献或生成新快照后手动运行。</p>
        </Disclosure>
      ) : null}
    </section>
  );
}
