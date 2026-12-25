import {
  isArchiveTranslationStep,
  type ArchiveEstimateComponent,
  type EstimateRange,
} from "@sciretriever/contracts";

export interface Usage {
  calls: number;
  input_tokens: number;
  output_tokens: number;
}

export function totals(components: readonly ArchiveEstimateComponent[]) {
  const total = (
    key: "calls" | "input_tokens" | "output_tokens",
  ): EstimateRange | null =>
    components.some((c) => c[key] === null)
      ? null
      : {
          median: components.reduce((n, c) => n + c[key]!.median, 0),
          p90: components.reduce((n, c) => n + c[key]!.p90, 0),
        };
  return {
    calls: total("calls"),
    input_tokens: total("input_tokens"),
    output_tokens: total("output_tokens"),
  };
}
/** Median and P90 of the samples, times the units still to do. */
export function range(samples: readonly Usage[], units: number) {
  if (units === 0)
    return {
      sample_count: samples.length,
      input_tokens: [0, 0],
      output_tokens: [0, 0],
    };
  if (!samples.length)
    return { sample_count: 0, input_tokens: null, output_tokens: null };
  const quantile = (key: "input_tokens" | "output_tokens", q: number) => {
    const values = samples.map((s) => s[key]).sort((a, b) => a - b);
    return Math.ceil(
      values[Math.max(0, Math.ceil(values.length * q) - 1)]! * units,
    );
  };
  return {
    sample_count: samples.length,
    input_tokens: [
      quantile("input_tokens", 0.5),
      quantile("input_tokens", 0.9),
    ],
    output_tokens: [
      quantile("output_tokens", 0.5),
      quantile("output_tokens", 0.9),
    ],
  };
}

/** What a page takes to translate without a history: six papers measured on 2026-12-25. */
const DEFAULT_TRANSLATION_PER_PAGE = {
  input_tokens: 3_750,
  output_tokens: 1_900,
};
/**
 * The cost of translating so many pages whole, from earlier translations: one
 * that reused some units counts as the share of its pages it asked for. A
 * draft translated first and the proofread text after it cost this together.
 */
export function translationEstimate(
  pages: number | null,
  history: readonly (Usage & {
    readonly step: string;
    readonly stats: Readonly<Record<string, unknown>>;
  })[],
): ArchiveEstimateComponent & { readonly kind: "translate" } {
  const samples = history.flatMap(({ step, stats, ...used }) => {
    const share = Number(stats.requested_units) / Number(stats.units),
      asked = Number(stats.pages) * share;
    return (step === "translate" || isArchiveTranslationStep(step)) &&
      stats.status === "done" &&
      stats.usage_complete === true &&
      asked > 0 &&
      Number.isFinite(asked)
      ? [
          {
            calls: used.calls / asked,
            input_tokens: used.input_tokens / asked,
            output_tokens: used.output_tokens / asked,
          },
        ]
      : [];
  });
  const estimate = (key: keyof Usage): EstimateRange | null => {
    if (pages === 0) return { median: 0, p90: 0 };
    if (pages === null) return null;
    const sorted = samples.map((s) => s[key]).sort((a, b) => a - b),
      fallback = key === "calls" ? null : DEFAULT_TRANSLATION_PER_PAGE[key],
      at = (q: number) =>
        sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] ?? fallback;
    const median = at(0.5),
      p90 = at(0.9);
    return median === null || p90 === null
      ? null
      : { median: Math.ceil(median * pages), p90: Math.ceil(p90 * pages) };
  };
  return {
    kind: "translate",
    step: "translate",
    unit: "page",
    units: pages,
    sample_count: samples.length,
    basis: samples.length ? "matching-history" : "default",
    calls: estimate("calls"),
    input_tokens: estimate("input_tokens"),
    output_tokens: estimate("output_tokens"),
    unknown_code: pages === null ? "pages-unknown" : null,
  };
}
