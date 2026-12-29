import { expect, it } from "vitest";
import type { ApiClient } from "../src/app/data/api.js";
import { progressSubject } from "../src/app/data/progress-tasks.js";
import { taskTitle } from "../src/app/data/tasks.js";
import {
  operatorName,
  shownOperatorName,
} from "../src/app/data/operator-names.js";
import {
  getDraft,
  prepareSubmission,
} from "../src/app/features/processing/form.js";

const question =
  "Does this paper experimentally demonstrate a chemical synthesis? Answer based on the experimental section only.";

it("names a run by its question, cut at a word with “…” when it is long", () => {
  const draft = getDraft({} as ApiClient);
  const name = prepareSubmission({ ...draft, kind: "labels", question }, [
    "00000000-0000-4000-8000-000000000001",
  ]).request.name;
  expect(name).toBe(
    "问答标注 · Does this paper experimentally demonstrate a chemical synthesis? Answer based…",
  );
  const short = "Is it a review?";
  expect(operatorName("labels", ` ${short}\n`)).toBe(`问答标注 · ${short}`);
  expect(operatorName("records", "a  record\nper paper")).toBe(
    "记录提取 · a record per paper",
  );
  // Chinese has no spaces to cut at, and a symbol of two units stays whole.
  const chinese = "逐篇回答这篇文献是否用实验证明了化学合成".repeat(5);
  expect(operatorName("knowledge-synthesis", chinese)).toBe(
    `文献综合 · ${chinese.slice(0, 79)}…`,
  );
  expect(operatorName("labels", `${"字".repeat(78)}𝑥𝑦𝑧`)).toBe(
    `问答标注 · ${"字".repeat(78)}…`,
  );
  // One long word, a formula or an address, is not dropped whole.
  expect(operatorName("labels", "x".repeat(100))).toBe(
    `问答标注 · ${"x".repeat(79)}…`,
  );
});

it("shows a name stored cut at 80 characters as cut, and leaves the others alone", () => {
  const cut = `问答标注 · ${question.slice(0, 80)}`;
  expect(shownOperatorName(cut)).toBe(`${cut}…`);
  for (const whole of [
    "快照综合",
    `问答标注 · ${"a".repeat(79)}`,
    `问答标注 · ${"a".repeat(79)}?`,
    `我起的名字 · ${"a".repeat(80)}`,
    operatorName("labels", question),
    operatorName("labels", "字".repeat(80)),
  ])
    expect(shownOperatorName(whole)).toBe(whole);
  // The task page and “进行中” say the same name.
  const job = {
    selector: {
      schema_version: 3,
      request: {
        schema_version: 2,
        collection_name: cut,
        operations: [
          { operation: "run-processor", request: { inputs: [] } },
          { operation: "run-processor", request: { inputs: [] } },
        ],
      },
    },
  };
  expect(taskTitle(job)).toContain(`${cut}…`);
  expect(progressSubject(job).title).toContain(`${cut}…`);
});
