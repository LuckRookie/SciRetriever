import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  ARCHIVE_STEPS,
  ARCHIVE_TEXT_STOP_CODES,
  BROWSER_AGENT_STOP_REASONS,
  DRAFT_FAILURE_CODES,
} from "@sciretriever/contracts";
import { failureReason } from "../src/app/data/failure-words.js";
import { causeText, paperState } from "../src/app/data/process-text.js";
import { pastReason, resultParts } from "../src/app/data/task-text.js";
import { paper, task } from "./task-page-fixture.js";

const server = fileURLToPath(new URL("../../server/src/", import.meta.url));
/** Where a paper's processing, or the getting of its PDF, can throw. */
const FOLDERS = [
  "agents",
  "analysis",
  "application/jobs",
  "archive",
  "document",
  "layers",
  "parsing",
  "proofread",
  "tags",
  "translation",
];
const CODE = /"([a-z][a-z0-9]*(?:-[a-z0-9]+)+)"/gu;
const codesIn = (text: string) =>
  [...text.matchAll(CODE)].map(([, code]) => code!);
/** The first argument of a call that begins at `from`. */
function firstArgument(source: string, from: number): string {
  let depth = 1,
    at = from;
  for (; at < source.length && depth; at++) {
    const c = source[at]!;
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 1) break;
  }
  return source.slice(from, at);
}
/** Every code an error of these folders is made with, as the source has them. */
async function thrownCodes() {
  const codes = new Set<string>();
  for (const folder of FOLDERS)
    for (const file of await readdir(join(server, folder), {
      recursive: true,
    })) {
      if (!file.endsWith(".ts")) continue;
      const source = await readFile(join(server, folder, file), "utf8");
      // `new Error("…")` is left out: its text is a message, never a code.
      for (const call of source.matchAll(
        /new \w+(?:Error|Failure)\(|\b(?:fail|failWithUsage|processorError)\(/gu,
      ))
        for (const code of codesIn(
          firstArgument(source, call.index + call[0].length),
        ))
          codes.add(code);
      // The codes an error class says it may have.
      for (const [union] of source.matchAll(
        /readonly code:\s*(?:\|?\s*"[a-z-]+"\s*)+/gu,
      ))
        for (const code of codesIn(union)) codes.add(code);
      if (folder === "application/jobs")
        for (const [field] of source.matchAll(/\bcode:[^,{}]*[,}]/gu))
          for (const code of codesIn(field)) codes.add(code);
    }
  // Getting a PDF, whose codes are chosen in one place.
  const completion = await readFile(
    join(server, "entry/database-completion.ts"),
    "utf8",
  );
  for (const [, code] of completion.matchAll(
    /"((?:pdf|completion)-[a-z-]+)"/gu,
  ))
    codes.add(code!);
  for (const [, code] of (
    await readFile(join(server, "entry/literature-completion.ts"), "utf8")
  ).matchAll(/code: "([a-z-]+)"/gu))
    codes.add(code!);
  return codes;
}

/** Page specs “任务详情”: a reason in words, never a code of the program's. */
it("has words for every code that a task, a step or a paper can end with", async () => {
  const thrown = await thrownCodes();
  // Found where they are thrown, so that a new one is found too.
  for (const known of [
    "parser-cancelled",
    "agent-remote",
    "translation-incomplete",
    "processor-model-response",
    "execution-handler-failed",
    "pdf-route-cooling-down",
    "tags-empty",
  ])
    expect(thrown).toContain(known);
  const codes = [
    ...thrown,
    ...ARCHIVE_TEXT_STOP_CODES,
    ...DRAFT_FAILURE_CODES,
    ...ARCHIVE_STEPS.map((step) => `${step}-failed`),
    ...BROWSER_AGENT_STOP_REASONS.map((r) => `pdf-browser-agent-${r}`),
    "archive-step-failed",
    "pdf-reader-timeout",
  ];
  expect(codes.length).toBeGreaterThan(250);
  expect(codes.filter((code) => /错误码/u.test(failureReason(code)))).toEqual(
    [],
  );
  expect(
    codes.filter((code) => /[a-z]+-[a-z]/u.test(pastReason(code))),
  ).toEqual([]);
  // One that nobody knows is shown as it is; none kept is said to be none.
  expect(failureReason("quux-exploded")).toBe("错误码 quux-exploded");
  expect(failureReason("processing-failed")).toBe("原因未记录");
  expect(pastReason("processing-failed")).toBe("原因未记录");
});

it("says what stopped a paper then", () => {
  expect(pastReason("parser-cancelled")).toBe("解析曾被取消");
  expect(pastReason("parser-unavailable")).toBe("当时解析服务没有运行");
  expect(failureReason("agent-remote")).toBe("模型服务返回错误");
});

/** Page specs “任务”: what can be read already did not fail. */
it("says what is missing of a paper that can be read, and not that it failed", () => {
  const words = (
    result: { parsed: number; failed: number },
    unfinished: { papers: number; steps: string[] },
    over: Parameters<typeof task>[1] = {},
  ) =>
    resultParts(
      task(1, {
        kind: "full-text",
        status: "failed",
        papers: 16,
        result: {
          type: "full-text",
          translated: null,
          skipped: 0,
          ...result,
          unfinished,
        },
        failure: { code: "agent-remote", step: "metadata" },
        ...over,
      }),
    );
  expect(
    words({ parsed: 16, failed: 0 }, { papers: 1, steps: ["metadata"] }),
  ).toEqual([
    { text: "已解析 16 篇" },
    { text: "1 篇的书目未完成", tone: "unfinished" },
  ]);
  // One that has no text did fail, and says why.
  expect(
    words(
      { parsed: 14, failed: 2 },
      { papers: 3, steps: ["metadata", "tags"] },
      { failure: { code: "parser-structure", step: "parse" } },
    ).map(({ text }) => text),
  ).toEqual([
    "已解析 14 篇",
    "3 篇的书目、标签未完成",
    "失败 2 篇 · 解析结果无法识别",
  ]);
  expect(
    words(
      { parsed: 1, failed: 0 },
      { papers: 1, steps: ["metadata"] },
      { papers: 1 },
    ).map(({ text }) => text),
  ).toEqual(["已解析 1 篇", "书目未完成"]);
  expect(
    words(
      { parsed: 5, failed: 0 },
      { papers: 2, steps: [] },
      { status: "interrupted", failure: null },
    ).map(({ text }) => text),
  ).toEqual(["已解析 5 篇", "2 篇未全部完成", "已中断"]);

  const row = paper(1, "One", {
    state: "unsuccessful",
    cause: "failed",
    unfinished: ["metadata"],
  });
  expect(paperState(row, "full-text", false)).toEqual({
    text: "书目未完成",
    tone: "unfinished",
  });
  expect(
    causeText(
      {
        code: "failed",
        detail: "agent-remote",
        step: "metadata",
        source: null,
        doi: null,
        actions: ["redo"],
      },
      row.unfinished,
    ),
  ).toEqual({ title: "书目未完成", note: "模型服务返回错误" });
});
