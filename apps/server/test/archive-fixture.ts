import type { DatabaseSync } from "node:sqlite";
import type { ArchiveStep } from "@sciretriever/contracts";
import { expect, vi } from "vitest";
import { SqliteArchiveTextStorage } from "../src/storage/archive-text.js";
import { archiveModel } from "./archive-model-fixture.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
export { archiveModel } from "./archive-model-fixture.js";
export async function archiveFixture({
  draft_first = false,
  ...options
}: Parameters<typeof coreProcessingFixture>[0] & {
  /**
   * Translate the draft while it is proofread, as the product does (spec
   * 9.11). Off, the steps after it do all the translating, for tests that
   * count what those ask for; `read-first.test.ts` covers it.
   */
  readonly draft_first?: boolean;
} = {}) {
  const e = await coreProcessingFixture(options);
  const opened = () => {
    if (!draft_first && e.app.processingTasks)
      Object.assign(
        (e.app.processingTasks as unknown as { runtime: { archive: object } })
          .runtime.archive,
        { draftOf: async () => null },
      );
    return e.app;
  };
  e.setText(
    "# Abstract\n\nFixture Author studies synthetic spectroscopy.\n\n# Introduction\n\nA complete synthetic study.\n\n# Conclusion\n\nSpectroscopy is the main theme.\n\n# References\n\n[1] Example synthetic reference.\n",
  );
  e.setModel(archiveModel);
  const id = e.rawParseRequest.literature_id;
  const submit = async (
    key: string,
    signal?: AbortSignal,
    from_step: ArchiveStep | null = null,
  ) => {
    const job = await opened().processingTasks!.submit({
      schema_version: 1,
      idempotency_key: key,
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: id,
            mode: "full",
            from_step,
          },
        },
      ],
    });
    await e.app.processingTasks!.run(job.job_id, signal);
    return e.app.processingTasks!.read(job.job_id);
  };
  return {
    ...e,
    get app() {
      return opened();
    },
    get modelCalls() {
      return e.modelCalls;
    },
    get parseCalls() {
      return e.parseCalls;
    },
    id,
    submit,
  };
}

/** Move the arranged introduction to methods: the flow X role edit. */
export async function moveIntroductionToMethods(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  actor: string,
) {
  const part = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!,
    old = (await new SqliteArchiveTextStorage(e.app.database, e.app.files).load(
      part.proofread_id!,
    ))!,
    leaves = old.bundle.leaves.filter(
      (l) =>
        l.destination.kind === "assigned" &&
        l.destination.target.role === "introduction",
    );
  expect(leaves.length).toBeGreaterThan(0);
  const edited = await e.app.archiveArrangement.edit(
    {
      schema_version: 2,
      literature_id: e.id,
      asset_id: e.asset.asset_id,
      expected_proofread_id: old.version.proofread_id,
      expected_arrangement_id: old.version.arrangement_id,
      expected_manual_revision: 0,
      changes: leaves.map((l) => ({
        kind: "assign",
        leaf_id: l.leaf.leaf_id,
        target: { role: "methods" },
        presentation:
          l.destination.kind === "assigned"
            ? l.destination.presentation
            : { kind: "content" },
      })),
    },
    actor,
  );
  // A role move keeps every page's retained text, so it renders at once.
  expect(edited.pending_page_indexes).toEqual([]);
}

/** Main part input object for direct archive step `build({ ..., force: true })` calls. */
export async function mainBuildTarget(
  e: Awaited<ReturnType<typeof archiveFixture>>,
) {
  const part = (await e.app.archive.status(e.id)).parts.find(
    (p) => p.part === "main",
  )!;
  return {
    literature_id: e.id,
    asset_id: part.asset_id,
    document_version_id: part.document_version_id!,
    annotation_id: part.structure_annotation_id!,
    force: true as const,
  };
}

/** Save an updated proofread markdown for `part` using the live arrangement version. */
export async function saveEditedProofreadMarkdown(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  part: { asset_id: string; proofread_id: string | null },
  edit: (markdown: string) => string,
  actor = "fixture-user",
) {
  const current = (await new SqliteArchiveTextStorage(
    e.app.database,
    e.app.files,
  ).load(part.proofread_id!))!;
  const editor = await e.app.proofreading!.editor({ asset_id: part.asset_id });
  await e.app.archiveArrangement.save(
    {
      schema_version: 2,
      literature_id: e.id,
      asset_id: part.asset_id,
      proofread_id: part.proofread_id,
      expected_arrangement_id: current.version.arrangement_id,
      expected_manual_revision: 0,
      markdown: edit(editor.text),
      actor,
    },
    actor,
  );
}

/** Minimal valid synthetic PDF with one text page per string entry. */
export function syntheticTextPagesPdf(pageTexts: readonly string[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageTexts.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${pageTexts.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < pageTexts.length; i++) {
    const stream = `BT /F1 12 Tf 40 740 Td (${pageTexts[i]}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    );
  }
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(body);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  return Buffer.from(
    body +
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
      offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join("") +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}

/** Read recorded `agent_sessions`, `agent_session_events`, and `task_model_usage` rows for a step kind. */
export function readAgentStepTrace(
  db: DatabaseSync,
  literatureId: string,
  jobId: string,
  subjectKind: string,
) {
  const sessions = db
    .prepare(
      "SELECT session_id,role,job_id,literature_id,subject_json,status,calls,input_tokens,output_tokens FROM agent_sessions WHERE literature_id=? AND json_extract(subject_json,'$.kind')=?",
    )
    .all(literatureId, subjectKind) as Record<string, unknown>[];
  const events = db
    .prepare(
      "SELECT e.kind,e.payload_json FROM agent_session_events e JOIN agent_sessions s USING(session_id) WHERE s.literature_id=? AND json_extract(s.subject_json,'$.kind')=?",
    )
    .all(literatureId, subjectKind) as { kind: string; payload_json: string }[];
  const kinds = new Set(events.map((ev) => ev.kind));
  const allPayloads = events.map((ev) => ev.payload_json).join("\n");
  const failedRow = events.find((ev) => ev.kind === "model-failed");
  const okRow = events.find((ev) => ev.kind === "model-response");
  const usage = db
    .prepare(
      "SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=? AND literature_id=? AND role='translation'",
    )
    .get(jobId, literatureId) as Record<string, number>;
  return {
    sessions,
    events,
    kinds,
    allPayloads,
    failedPayload: failedRow
      ? (JSON.parse(failedRow.payload_json) as Record<string, unknown>)
      : null,
    okPayload: okRow
      ? (JSON.parse(okRow.payload_json) as Record<string, unknown>)
      : null,
    usage,
  };
}

/**
 * Run a backoff test under deterministic `Math.random` (0.5) and fake timers,
 * recording all `setTimeout` delays >= 15_000 ms and restoring timers/spies on exit.
 */
export async function withBackoffFakeTimers<T>(
  run: (ctx: {
    waitDelays: number[];
    flushUntil: (done: () => boolean, timeoutMs?: number) => Promise<void>;
    track: <P extends Promise<unknown>>(promise: P) => P;
  }) => Promise<T>,
): Promise<T> {
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const realSetTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const waitDelays: number[] = [];
  const fakeSetTimeout = globalThis.setTimeout;
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === "number" && delay >= 15_000) waitDelays.push(delay);
    return fakeSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  const flushUntil = async (done: () => boolean, timeoutMs = 10_000) => {
    const deadline = performance.now() + timeoutMs;
    while (!done() && performance.now() < deadline) {
      await new Promise<void>((r) => realSetTimeout(r, 10));
    }
  };
  const pending: Promise<unknown>[] = [];
  const track = <P extends Promise<unknown>>(promise: P): P => {
    promise.catch(() => undefined);
    pending.push(promise);
    return promise;
  };
  try {
    return await run({ waitDelays, flushUntil, track });
  } finally {
    timeoutSpy.mockRestore();
    vi.useRealTimers();
    randomSpy.mockRestore();
    for (const p of pending) await p.catch(() => undefined);
  }
}
