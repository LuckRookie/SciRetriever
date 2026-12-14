import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

it("opens the summary of the row pressed, each row named by its angle", async () => {
  const w = await nextWorkspace();
  try {
    const e = w.env,
      id = e.parseRequest.literature_id;
    const run = async (
      key: string,
      spec: Record<string, unknown>,
      text: string,
    ) => {
      e.setModel((input) => ({
        outcome: "completed",
        title: key,
        statements: [
          {
            statement_id: "s1",
            category: "finding",
            epistemic: "reported",
            text,
            conditions: [],
            quantity: null,
            evidence_segment_ids: [input.segments![0]!.segment_id],
          },
        ],
      }));
      await e.app.processors!.runBatch({
        schema_version: 1,
        idempotency_key: key,
        name: key,
        processor: { id: "summary", version: "2" },
        spec,
        inputs: [{ kind: "literature", literature_id: id }],
      });
    };
    await run(
      "earlier",
      { purpose: "question", question: "How was it measured?" },
      "EARLIER summary text.",
    );
    await run("later", { purpose: "overview" }, "LATER summary text.");
    const p = w.page;
    await p.goto(`${w.origin}/?literature=${id}&reader=results`);
    const row = (angle: string) =>
      p.locator(".paper-result", {
        has: p.getByRole("heading", { name: `全文总结 · ${angle}` }),
      });
    await row("How was it measured?").waitFor();
    await row("概览").waitFor();
    await row("How was it measured?")
      .getByRole("button", { name: "阅读总结", exact: true })
      .click();
    const summary = p.getByRole("region", { name: "文献总结", exact: true });
    await expect
      .poll(() => summary.textContent())
      .toContain("EARLIER summary text.");
    expect(await summary.textContent()).not.toContain("LATER summary text.");
    // Its running head says the machine wrote it, and to what end.
    expect(
      await summary.locator(".reader-page-header-view").textContent(),
    ).toMatch(/^机器总结 · How was it measured\? · 依据\S*全文 · /u);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
