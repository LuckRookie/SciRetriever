import { expect, it } from "vitest";
import {
  ContractValidationError,
  parseTaskAttention,
  parseTaskAttentionIgnore,
  parseTaskPaperProcess,
  parseTaskSummary,
} from "../src/index.js";

const summary = {
  job_id: "job-1",
  kind: "acquire-pdf",
  status: "completed",
  created_at: "2026-12-29T07:00:00.000Z",
  finished_at: "2026-12-29T07:01:00.000Z",
  subject: { papers: 6, first_title: "A paper", query: null, name: null },
  actor: null,
  actor_label: "历史记录",
  result: { type: "pdf", obtained: 5, not_found: 1, skipped: 0, failed: 0 },
  failure: null,
};

it("reads a task's result by its type", () => {
  expect(parseTaskSummary(summary)).toEqual(summary);
  expect(() =>
    parseTaskSummary({ ...summary, result: { type: "pdf", obtained: 5 } }),
  ).toThrow(ContractValidationError);
});

it("reads what needs a person, and what is to be ignored", () => {
  const value = {
    count: 1,
    items: [
      {
        kind: "unreadable",
        count: 2,
        reasons: [{ reason: "parser-unavailable", count: 2 }],
        papers: [],
      },
    ],
    incomplete: { count: 7 },
    truncated: false,
  };
  expect(parseTaskAttention(value)).toEqual(value);
  expect(parseTaskAttentionIgnore({ job_ids: ["job-1"] })).toEqual({
    job_ids: ["job-1"],
  });
  expect(() => parseTaskAttentionIgnore({ jobs: [] })).toThrow(
    ContractValidationError,
  );
});

it("reads a browser step as the action record it is", () => {
  const action = {
    seq: 1,
    at: "2026-12-29T07:00:30.000Z",
    actor: "agent",
    kind: "navigation",
    url: "https://doi.org/",
  };
  const process = (step: unknown) => ({
    job_id: "job-1",
    paper: {
      target_id: "target-1",
      literature_id: null,
      title: null,
      state: "unsuccessful",
      skipped: false,
      via: null,
      cause: "doi-unknown",
      started_at: null,
      finished_at: null,
      elapsed_ms: 0,
    },
    cause: {
      code: "doi-unknown",
      detail: null,
      step: null,
      source: null,
      doi: "10.1021/jo9006943.s004",
      actions: ["edit-doi", "upload-pdf"],
    },
    sources: [],
    unused_sources: [],
    browser: {
      record: "recorded",
      sessions: [],
      steps: [{ session_id: "browser-1", action: step, frame_url: null }],
    },
    steps: [],
    usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
  });
  expect(
    parseTaskPaperProcess(process(action)).browser.steps[0]!.action,
  ).toEqual(action);
  expect(() =>
    parseTaskPaperProcess(process({ ...action, kind: "thought" })),
  ).toThrow(ContractValidationError);
});
