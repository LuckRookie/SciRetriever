import type { SourceProblem, SourceRatio } from "@sciretriever/contracts";

/** A ratio as people read it; a zero denominator is “no sample”, never 0%. */
export function percent(value: SourceRatio | null): string {
  if (!value) return "—";
  if (value.ratio === null) return "无样本";
  if (value.ratio > 0 && value.ratio < 0.01) return "<1%";
  return `${Math.round(value.ratio * 100)}%`;
}
/** Only the three problems a person can act on carry a name; everything else is “错误”. */
export function namedProblems(problems: readonly SourceProblem[]) {
  return [
    ...new Map(
      problems
        .filter((p) => p.display !== "error")
        .map((p) => [p.display, p] as const),
    ).values(),
  ];
}
