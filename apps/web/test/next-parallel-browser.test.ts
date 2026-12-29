import {
  workbenchTestAccess,
  loginWorkbenchPage,
} from "../../server/test/workbench-auth-fixture.js";
import { nextAssets, motionOptions } from "./next-workspace-fixture.js";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import {
  parseDurableCandidate,
  parseLiteratureCurrentFacts,
} from "@sciretriever/contracts";
import { serveTasks, uuid } from "./task-page-fixture.js";
import { RUNNING, watchedScene } from "./task-page-scenes.js";
import { createBrowserArticleFlow } from "../../server/src/browser/article-flow.js";
import { BrowserCaptureBatch } from "../../server/src/browser/capture-batch.js";
import { BrowserObservationStore } from "../../server/src/browser/observation.js";
import { ProductionWorkbenchSession } from "../../server/src/workbench/production-session.js";
import { startWorkbenchHttp } from "../../server/src/workbench/http.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

it("shows each paper of a task its own live page, gives control back on changing the paper, and keeps the codes for the diagnostics", async () => {
  const aId = FIXTURE_LITERATURE.literature_id;
  const bId = "00000000-0000-0000-0000-000000000003";
  const metadata = parseLiteratureCurrentFacts({
    literature: FIXTURE_LITERATURE,
    metadata_snapshot: { revision: 1, sha256: "a".repeat(64) },
    primary_asset: null,
  }).metadata_snapshot;
  const workbench = new ProductionWorkbenchSession(aId, async () => {
    throw new Error("Unexpected second model owner");
  });
  const candidates = new Map<string, BrowserCaptureBatch>();
  let entered!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const flow = createBrowserArticleFlow({
    session_id: "web-parallel",
    observations: new BrowserObservationStore(),
    collaboration: workbench,
    onSession: (execution) => {
      candidates.set(execution.session_id, new BrowserCaptureBatch(1));
    },
    candidateSource: (identity) => ({
      hasCandidate: () => candidates.get(identity.session_id)!.hasCandidate(),
      next: (signal) => candidates.get(identity.session_id)!.next(signal),
    }),
    decide: async (_o, _f, _s, _g, _t, _h, _feedback, lifecycle) => {
      lifecycle!.onDispatched();
      entered();
      return new Promise<never>(() => {});
    },
    pages: {
      openPage: async (incoming) => ({
        page: {
          id: `page-${incoming.session_identity!.session_id}`,
          url: () => incoming.start_url!,
          title: async () =>
            incoming.literature_id === aId
              ? "Synthetic article A"
              : "Synthetic article B",
          close: async () => undefined,
          snapshot: async () => ({
            document_generation: 1,
            url: incoming.start_url!,
            title:
              incoming.literature_id === aId
                ? "Synthetic article A"
                : "Synthetic article B",
            text: "Synthetic visible page",
            screenshot: null,
            viewport: { width: 800, height: 600, device_scale_factor: 1 },
            elements: [],
          }),
          apply: async () => undefined,
        },
        session_id: incoming.session_identity!.session_id,
        stopNetwork: async () => undefined,
        close: async () => undefined,
      }),
    },
  });
  const open = (articleId: string, sessionId: string) =>
    flow.open!({
      literature_id: articleId,
      identifier: "doi:10.5555/parallel",
      version: "published",
      start_url: "https://fixture.example.test/article",
      metadata_snapshot: metadata,
      signal: new AbortController().signal,
      generation: 1,
      session_identity: {
        session_id: sessionId,
        operation_id: "web-parallel-operation",
        generation: 1,
        literature_id: articleId,
        metadata_snapshot: metadata,
      },
    });
  const a = await open(aId, "web-session-a");
  const b = await open(bId, "web-session-b");
  const assets = await nextAssets();
  const http = await startWorkbenchHttp({
    access: workbenchTestAccess,
    session: workbench,
    assets,
  });
  const browser = await chromium.launch({
    ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
      : {}),
    headless: true,
  });
  try {
    const context = await browser.newContext(motionOptions());
    const failures: string[] = [];
    await context.route("**/*", async (route) => {
      if (new URL(route.request().url()).origin !== http.origin) {
        failures.push("External request attempted");
        await route.abort();
      } else await route.continue();
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => failures.push(error.message));
    await loginWorkbenchPage(page, http.origin);
    const scene = watchedScene(aId),
      papers = scene.details![uuid(RUNNING)]!.papers!;
    await serveTasks(page, {
      ...scene,
      details: {
        ...scene.details,
        [uuid(RUNNING)]: {
          ...scene.details![uuid(RUNNING)]!,
          papers: papers.map((one, n) =>
            n === 1 ? { ...one, literature_id: bId } : one,
          ),
        },
      },
    });
    await page.goto(
      `${http.origin}/?view=task&task=${uuid(RUNNING)}&paper=target-2`,
    );
    const shown = (title: string) =>
      page.locator(`.browser-address[title="${title}"]`).waitFor();
    const paper = (n: number) => page.locator(".paper-list > ul > li").nth(n);
    await shown("Synthetic article A");
    expect(await paper(1).textContent()).toContain("Agent 正在操作");
    const tools = page.getByRole("button", { name: "更多操作", exact: true });
    await tools.click();
    await page.getByRole("button", { name: "暂停 Agent", exact: true }).click();
    await expect
      .poll(() => page.locator(".browser-control-note").textContent())
      .toContain("人工操作中 · Agent 已暂停");
    const client = workbench.view().control.controller_id!;
    const aEpoch = workbench.view().control.epoch;
    const step = b.step();
    await dispatched;
    b.transferStarted("web-transfer-b");
    expect(await step).toMatchObject({ kind: "suspended" });
    await page
      .getByLabel("对当前文献的指导", { exact: true })
      .fill("This draft only belongs to article A.");
    await paper(1).locator("[data-paper]").click();
    await shown("Synthetic article B");
    await tools.click();
    expect(
      await page.getByLabel("对当前文献的指导", { exact: true }).inputValue(),
    ).toBe("");
    const live = page.locator(".browser-live");
    expect(await live.textContent()).toContain("剩余 29 次模型调用");
    await expect
      .poll(() => workbench.view().control.controller_id)
      .not.toBe(client);
    expect(workbench.view().control.epoch).toBeGreaterThan(aEpoch);
    const candidate = parseDurableCandidate({
      transfer_id: "web-transfer-b",
      state: "durable-ready",
      source_name: "browser",
      source_record_id: null,
      capture: null,
      reference: `.candidates/${"b".repeat(64)}.bin`,
      sha256: "b".repeat(64),
      size_bytes: 32,
    });
    b.transferCompleted(candidate.transfer_id);
    candidates
      .get(b.session_id)!
      .add({ transfer_id: candidate.transfer_id, candidate, accepted: true });
    workbench.captured(
      bId,
      {
        transfer_id: candidate.transfer_id,
        sha256: candidate.sha256,
        size_bytes: 32,
        page_count: 1,
        disposition: "accepted",
        publication: null,
      },
      b.session_id,
    );
    b.candidateReady();
    expect(await b.step()).toMatchObject({ kind: "candidate", candidate });
    const files = page.getByRole("region", { name: "下载的文件" });
    await files.waitFor();
    expect(await files.locator(":scope > div").count()).toBe(1);
    // Ids and codes are not on the page but in “更多操作 → 复制诊断信息”
    // (design core rule 8).
    expect(await live.textContent()).not.toContain(candidate.sha256);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
    await live
      .getByRole("button", { name: "复制诊断信息", exact: true })
      .click();
    await page.locator(".ui-toast", { hasText: "已复制诊断信息" }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/^session_id: \S+$/mu);
    expect(copied).toContain(`sha256 ${candidate.sha256}`);
    // Its browser closed, what the Agent did is read from the record.
    await b.close({ kind: "retained", code: "publication-disk-full" });
    await live.waitFor({ state: "detached" });
    await paper(0).locator("[data-paper]").click();
    await shown("Synthetic article A");
    await tools.click();
    expect(await files.count()).toBe(0);
    expect(await live.textContent()).toContain("剩余 30 次模型调用");
    const candidateA = parseDurableCandidate({
      ...candidate,
      transfer_id: "web-transfer-a",
      sha256: "a".repeat(64),
      reference: `.candidates/${"a".repeat(64)}.bin`,
    });
    candidates.get(a.session_id)!.add({
      transfer_id: candidateA.transfer_id,
      candidate: candidateA,
      accepted: true,
    });
    workbench.captured(
      aId,
      {
        transfer_id: candidateA.transfer_id,
        sha256: candidateA.sha256,
        size_bytes: candidateA.size_bytes,
        page_count: 1,
        disposition: "accepted",
        publication: null,
      },
      a.session_id,
    );
    a.candidateReady();
    expect(await a.step()).toMatchObject({
      kind: "candidate",
      candidate: candidateA,
    });
    await a.close({ kind: "published", receipt_id: "publication-web-a" });
    await live.waitFor({ state: "detached" });
    expect(workbench.view().session_outcome).toEqual({
      kind: "published",
      receipt_id: "publication-web-a",
    });
    expect(failures).toEqual([]);
  } finally {
    await browser.close();
    await http.close();
    await workbench.close();
    await Promise.all([
      a.close({ kind: "cancelled" }),
      b.close({ kind: "cancelled" }),
    ]);
  }
}, 60000);
