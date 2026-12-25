import { expect, it, vi } from "vitest";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { executeQuery } from "../src/entry/query-operations.js";
import {
  answer,
  library,
  main,
  read,
  type Loose,
} from "./read-first-fixture.js";

// The translation of a draft beside archiving and on request (spec 9.11).
it("translates the draft while the paper is proofread and keeps it for what did not change", async () => {
  const f = await library(1);
  try {
    const [id] = f.ids as [string],
      seen: string[] = [],
      states: unknown[] = [];
    f.e.setTranslation(({ units }) => {
      seen.push(...units.map((u) => u.text));
      return answer(units);
    });
    // Read after every step that ends: once there is a translation, there always is.
    const step = f.e.app.database.archive.bind(f.e.app.database);
    vi.spyOn(f.e.app.database, "archive").mockImplementation((async (
      op: string,
      value: Loose,
      signal?: AbortSignal,
    ) => {
      const result = await step(op as never, value as never, signal);
      if (op === "step" && value.receipt.status === "done") {
        const { document_version_id, text_level } = await main(f.e, id);
        const { translation } = (await executeQuery(
          f.query,
          "document-describe",
          { document_version_id },
        )) as Loose;
        states.push([value.receipt.step, text_level, translation.state]);
      }
      return result;
    }) as never);
    await f.begin([id]).then(f.ended);
    expect(await main(f.e, id)).toMatchObject({ text_level: "draft" });
    const drafted = seen.splice(0);
    expect(drafted.length).toBe(8);
    const job = await f.e.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "proofread",
      operations: [
        {
          operation: "build-archive",
          request: { schema_version: 2, literature_id: id, mode: "full" },
        },
      ],
    });
    await f.e.app.processingTasks!.run(job.job_id);
    const part = await main(f.e, id);
    expect(part.text_level).toBe("proofread");
    expect(states.map((s) => (s as string[])[2])).not.toContain("none");
    // The whole text was unchanged but for the references: nothing was asked again.
    expect(seen.filter((text) => drafted.includes(text))).toEqual([]);
    const { describe } = await read(f.query, part.document_version_id!);
    expect(describe.translation).toMatchObject({
      state: "complete",
      source_level: "proofread",
    });
  } finally {
    await f.close();
  }
}, 0);

it("translates the draft first when a paper that was never parsed is proofread", async () => {
  const f = await library(1);
  try {
    const [id] = f.ids as [string],
      seen: string[] = [];
    f.e.setTranslation(({ units }) => {
      seen.push(...units.map((u) => u.text));
      return answer(units);
    });
    const job = await f.e.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "proofread",
      operations: [
        {
          operation: "build-archive",
          request: { schema_version: 2, literature_id: id, mode: "full" },
        },
      ],
    });
    await f.e.app.processingTasks!.run(job.job_id);
    const part = await main(f.e, id),
      { describe } = await read(f.query, part.document_version_id!);
    expect(part.text_level).toBe("proofread");
    expect(describe.translation).toMatchObject({
      state: "complete",
      source_level: "proofread",
    });
    // One translation of the draft, one of the proofread text, and no
    // paragraph asked for twice.
    expect(
      f.rows(
        "SELECT content_version FROM document_translations WHERE literature_id=? AND status='complete'",
        id,
      ),
    ).toHaveLength(2);
    expect(new Set(seen).size).toBe(seen.length);
  } finally {
    await f.close();
  }
}, 0);

it("translates a draft on request, and estimates a scope before it is begun", async () => {
  const f = await library(3);
  try {
    const [id, other] = f.ids as [string, string],
      estimate = (literature_ids: readonly string[], translate = true) =>
        executeQuery(f.query, "usage-estimate", {
          kind: "parse-documents",
          request: {
            selector: { kind: "literatures", literature_ids },
            ...(translate ? { translate: { target_language: "zh-Hans" } } : {}),
          },
        }) as Promise<Loose>;
    expect(await estimate(f.ids)).toMatchObject({
      kind: "parse-documents",
      count: 3,
      total_pdf_pages: 36,
      components: [{ kind: "translate", basis: "default", units: 36 }],
      total: {
        input_tokens: { median: 135_000 },
        output_tokens: { median: 68_400 },
      },
    });
    await f.e.app.documentProcessing.parseDocuments({
      literature_id: other,
      asset_id: (await main(f.e, other)).asset_id,
      asset_sha256: (await main(f.e, other)).asset_sha256,
      profiles: ["vlm-engine"],
      force: false,
    });
    // Parsed: only its translation is left, of its one page.
    expect(await estimate([other])).toMatchObject({
      count: 1,
      total_pdf_pages: 1,
    });
    expect(await estimate([other], false)).toMatchObject({
      count: 0,
      reused_count: 1,
    });
    const translate = (literature_id: string) =>
      executeMaintenance(f.e.app, "document-translate", {
        literature_id,
        target_language: "zh-Hans",
      }) as Promise<Loose>;
    await expect(translate(id)).rejects.toMatchObject({
      code: "translation-needs-text",
    });
    const { job } = await translate(other);
    await f.ended(job.job_id);
    expect(await translate(other)).toMatchObject({
      outcome: "skipped",
      state: "complete",
    });
    // One whose text and translation are there is not in the scope any more.
    expect(await estimate([other])).toMatchObject({
      count: 0,
      reused_count: 1,
    });
  } finally {
    await f.close();
  }
}, 0);
