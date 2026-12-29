import { expect, it } from "vitest";
import { parseTaskSourceResults } from "@sciretriever/contracts";
import { SourceResultAggregation } from "../../server/src/application/source-results.js";
import { sourceTable } from "../src/app/features/tasks/source-lines.js";

const at = "2026-10-28T00:00:00.000Z";
const paper = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const STAGES: Record<string, string> = {
  browser: "browser",
  "sci-hub": "public-web",
};
const stage = (source: string) => STAGES[source] ?? "publisher-api";

/** A task's events through the service's own reducer: the lines must add up to them. */
function pdfTask(
  plans: readonly [tries: [string, string][], from: string | null][],
) {
  const t = new SourceResultAggregation();
  plans.forEach(([tries, from], n) => {
    const target_id = `t${n}`,
      literature_id = paper(n);
    for (const [source, result] of tries)
      t.accept({
        job_id: "job",
        kind: "acquisition-attempt",
        payload: {
          target_id,
          literature_id,
          attempt: {
            ...{ source, stage: stage(source), result },
            ...{ started_at: at, finished_at: at },
            requested: !["cooldown", "not-enabled"].includes(result),
          },
        },
      });
    t.accept({
      job_id: "job",
      kind: "pdf-source-result",
      payload: {
        target_id,
        result: {
          ...{ schema_version: 1, literature_id, finished_at: at },
          result: from ? "obtained" : "not-obtained",
          source: from,
          stage: from ? stage(from) : null,
          receipt_id: from ? `r${n}` : null,
          technical_details: { diagnostics: [] },
        },
      },
    });
  });
  return parseTaskSourceResults(t.task());
}

it("counts each paper once, under the way that gave it, most first, and a source never asked not at all", () => {
  const table = sourceTable({
    source_results: pdfTask([
      [[["elsevier", "hit"]], "elsevier"],
      [
        [
          ["elsevier", "miss"],
          ["browser", "hit"],
        ],
        "browser",
      ],
      [
        [
          ["elsevier", "miss"],
          ["wiley", "cooldown"],
          ["browser", "hit"],
        ],
        "browser",
      ],
      [
        [
          ["elsevier", "not-enabled"],
          ["sci-hub", "miss"],
        ],
        null,
      ],
    ]),
    discovery_sources: [],
  })!;
  expect(table.whole).toBe(4);
  expect(
    table.lines.map(({ name, got, beside }) => [name, got, beside]),
  ).toEqual([
    ["Agent 操作网页", 2, 2],
    ["Elsevier API", 1, 3],
    ["Sci-Hub", 0, 1],
  ]);
});

it("tells a lookup by the papers each source knew, and has no table without a source", () => {
  const t = new SourceResultAggregation();
  const emit = (source: string, n: number, phase: string, extra = {}) =>
    t.accept({
      job_id: "job",
      kind: "metadata-source",
      payload: {
        target_id: `t${n}`,
        progress: {
          ...{ schema_version: 1, record_id: `${source}-${n}`, source },
          ...{ purpose: "lookup", role: "primary", unit_id: paper(n) },
          ...{ at, phase, ...extra },
        },
      },
    });
  const asked = { crossref: ["hit", "hit"], openalex: ["hit", "miss"] };
  for (const [source, results] of Object.entries(asked))
    results.forEach((result, n) => {
      emit(source, n, "started");
      emit(source, n, "requested");
      emit(source, n, "finished", { result, problem: null });
    });
  const discovery_sources = Object.keys(asked).map((source) => ({
    ...{ source, found: 0, new: 0, incomplete: null },
  }));
  const table = sourceTable({
    source_results: parseTaskSourceResults(t.task()),
    discovery_sources,
  })!;
  expect(table.columns).toEqual(["查到", "尝试"]);
  expect(
    table.lines.map(({ name, got, beside }) => [name, got, beside]),
  ).toEqual([
    ["Crossref", 2, 2],
    ["OpenAlex", 1, 2],
  ]);
  expect(
    sourceTable({ source_results: pdfTask([]), discovery_sources: [] }),
  ).toBeNull();
});
