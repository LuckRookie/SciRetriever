import { expect, it } from "vitest";
import { archiveFixture } from "./archive-fixture.js";

type Json = Record<string, unknown>;
type Proofread = NonNullable<
  Awaited<ReturnType<typeof archiveFixture>>["app"]["archiveText"]
>["proofread"];
type PageReport = NonNullable<Parameters<Proofread>[4]>;

/**
 * Page specs “解析全文与加工任务的逐篇结果 · 进行中” (review R05, R06): while
 * the real orchestrator's proofread step runs, task-run gives the pages the
 * step's progress events have reported, and its first page names the targets
 * at work, without the page events restarting the step's clock.
 */
it("reads a running proofread's pages from its progress events, and the targets at work, into task-run", async () => {
  const e = await archiveFixture();
  try {
    const text = e.app.archiveText!;
    const original = text.proofread.bind(text);
    const seen: Json[] = [];
    let job = "";
    const read = async () =>
      (await e.app.database.review<Json>("task-run", {
        job_id: job,
        offset: 0,
        limit: 50,
      }))!;
    // The step reports four of eighteen pages, as the page service does,
    // and task-run is read before the step returns.
    text.proofread = async (asset, mode, retry, signal, onPage) => {
      seen.push(await read());
      const report: PageReport = onPage!;
      for (let accepted = 1; accepted <= 4; accepted++) {
        await report(
          // The orchestrator reads only a page's index, status and stop.
          {
            page_index: accepted - 1,
            status: "accepted",
            stop: null,
          } as unknown as Parameters<PageReport>[0],
          false,
          {
            calls: accepted,
            compaction_calls: 0,
            input_tokens: 100 * accepted,
            output_tokens: 50 * accepted,
            usage_complete: true,
            elapsed_ms: 10,
          },
          {
            required: 18,
            accepted,
            failed: 0,
            reused: 0,
            pending: 18 - accepted,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      seen.push(await read());
      return original(asset, mode, retry, signal, onPage);
    };
    const submitted = e.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "task-run-progress",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: e.id,
            mode: "full",
            from_step: null,
          },
        },
      ],
    });
    job = (await submitted).job_id;
    await e.app.processingTasks!.run(job);
    expect(seen).toHaveLength(2);
    const [before, after] = seen as [Json, Json];
    const proofread = (page: Json) => {
      const item = (page.items as Json[])[0]!;
      return ((item.archive as Json).steps as Json[]).find(
        (s) => s.step === "proofread",
      )!;
    };
    // No page reported yet: running, no count to show.
    expect(proofread(before)).toMatchObject({
      status: "running",
      pages: null,
    });
    // Four of eighteen, from the latest event of this attempt.
    expect(proofread(after)).toMatchObject({
      status: "running",
      pages: { required: 18, accepted: 4, pending: 14 },
    });
    // The whole task's targets at work, with the step's start kept.
    const active = (page: Json) => page.active as Json;
    expect(active(after)).toMatchObject({
      count: 1,
      items: [
        {
          literature_id: e.id,
          step: "proofread",
          pages: { required: 18, accepted: 4 },
        },
      ],
    });
    const started = (page: Json) =>
      ((active(page).items as Json[])[0] as Json).started_at;
    expect(started(after)).toBe(started(before));
    expect(typeof started(after)).toBe("string");
    // Ended: nothing at work, and the finished step keeps its own pages.
    const ended = await read();
    expect(active(ended)).toEqual({ count: 0, items: [] });
    expect(proofread(ended).status).toBe("done");
  } finally {
    await e.close();
  }
}, 120_000);
