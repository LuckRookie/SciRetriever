import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * The translated page is set by measuring its groups in a box beside the
 * page, some tens of times (`typeset.ts`). A rule elsewhere whose `:has()`
 * ends in an element it does not name (`.a:has(> .b) > :first-child`),
 * together with a `body:has()`, made the browser restyle the whole page for
 * each: ten seconds before a translated page showed (2026-12-26).
 */
it("restyles only what is put into the page, not the page around it", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('[data-pdf-page="1"][data-rendered]').waitFor();
    const all = await page.locator("*").count();
    const session = await page.context().newCDPSession(page);
    const counts: number[] = [];
    session.on("Tracing.dataCollected", ({ value }) => {
      for (const event of value as {
        name?: string;
        args?: { elementCount?: number };
      }[])
        if (event.name === "UpdateLayoutTree")
          counts.push(event.args?.elementCount ?? 0);
    });
    await session.send("Tracing.start", {
      traceConfig: { includedCategories: ["devtools.timeline"] },
    });
    await page.evaluate(() => {
      const host = document.createElement("div");
      document.body.append(host);
      for (let i = 0; i < 20; i++) {
        const group = document.createElement("div");
        group.innerHTML = `<div class="ft-block"><span class="katex">x</span></div>`;
        host.append(group);
        group.getBoundingClientRect();
        group.remove();
        host.getBoundingClientRect();
      }
      host.remove();
    });
    const done = new Promise((resolve) =>
      session.once("Tracing.tracingComplete", resolve),
    );
    await session.send("Tracing.end");
    await done;
    expect(counts.length).toBeGreaterThanOrEqual(20);
    expect(all).toBeGreaterThan(200);
    // Half of the measurements restyle a handful of elements at most.
    expect(counts.sort((a, b) => a - b)[counts.length >> 1]).toBeLessThan(20);
  } finally {
    await w.close();
  }
}, 180_000);
