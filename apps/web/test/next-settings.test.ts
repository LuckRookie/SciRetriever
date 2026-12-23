import { expect, it } from "vitest";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { offlineProbeSeams } from "../../server/test/offline-sources.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

it("saves rows as they change, refuses a save over a newer configuration, explains restart binding, and clears credentials", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "",
    failStatus = false,
    armStatus = false;
  const w = await nextWorkspace({
    path: "/?view=set",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      runtime_capabilities: {
        parsing: { assembled: true, unavailable_reason: null },
        metadata: [],
        acquisition: [
          {
            source_name: "core",
            selected: true,
            assembled: false,
            ready_at_startup: false,
            failure_code: "missing-credential",
          },
        ],
      },
      read: (signal) => owner.read(signal),
      status: (signal) => {
        if (failStatus) {
          failStatus = false;
          throw new Error("synthetic readiness failure");
        }
        return owner.status(signal);
      },
      publishConfiguration: async (
        configuration,
        baseline,
        sections,
        signal,
      ) => {
        const result = await owner.publishConfiguration(
          configuration,
          baseline,
          sections,
          signal,
        );
        if (armStatus) {
          armStatus = false;
          failStatus = true;
        }
        return result;
      },
      credential: (edit, baseline, signal) =>
        owner.credential(edit, baseline, signal),
      sourceOperation: (operation, value, signal) =>
        executeConfiguration(
          owner,
          operation,
          value,
          signal,
          offlineProbeSeams,
        ),
    }),
    ...{ ready: ".settings-content" },
  });
  try {
    const page = w.page;
    const tab = (name: string) =>
      page
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link", { name, exact: true })
        .click();
    const published = () =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          "/api/configuration/publish-json",
      );
    await tab("全文处理");
    // The parsing profile is read-only, inside the parsing service's row.
    await page.getByRole("button", { name: "MinerU", exact: true }).click();
    const profile = page.locator('[data-item="archive-profile"]');
    await profile.waitFor();
    expect(await profile.textContent()).toContain("vlm-engine");
    // A service without accounts has no members to offer services to.
    const offers = page.getByRole("switch", { name: /^向成员提供/u });
    expect(await offers.count()).toBe(0);
    // A number saves as it is left (page specs “设置 → 保存”); no block save.
    let publication = published();
    await page
      .getByRole("textbox", { name: "每篇标签上限", exact: true })
      .fill("9");
    await page.keyboard.press("Tab");
    expect((await publication).status()).toBe(200);
    await expect
      .poll(
        async () => (await owner!.read()).configuration.tags.max_per_literature,
      )
      .toBe(9);
    expect(
      await page.getByRole("button", { name: /保存解析全文/u }).count(),
    ).toBe(0);
    // The per-document call budget is gone; archive stops on repeated errors or no progress.
    expect(
      await page.getByRole("textbox", { name: "每篇矫正调用上限" }).count(),
    ).toBe(0);
    await tab("系统");
    // The line says the conclusion; the source not started, and what to
    // do, is the next line, in words (design core rule 8).
    const runtime = page.locator(".settings-runtime[data-state]");
    const note = page
      .getByRole("region", { name: "运行状态" })
      .locator(".settings-runtime-note");
    await expect.poll(() => note.textContent()).toContain("core");
    expect(await note.textContent()).toContain("重启服务后生效");
    expect(
      await page
        .getByRole("region", { name: "运行状态" })
        .getByRole("button", { name: "技术详情" })
        .count(),
    ).toBe(0);
    expect(await runtime.textContent()).toContain("重启服务后生效");
    expect(await runtime.textContent()).not.toContain("core");
    expect(await runtime.getAttribute("data-state")).toBe("restart-required");
    await tab("文献来源与 PDF");
    publication = published();
    await page
      .getByRole("textbox", { name: "书目结果上限", exact: true })
      .fill("501");
    await page.keyboard.press("Enter");
    expect((await publication).status()).toBe(200);
    await expect
      .poll(
        async () => (await owner!.read()).configuration.sources.metadata.limit,
      )
      .toBe(501);
    // Changed elsewhere meanwhile: the save is refused, the row says why and
    // shows the saved number again.
    const saved = await owner!.read(),
      changed = structuredClone(saved.configuration);
    const updated = {
      ...changed,
      sources: {
        ...changed.sources,
        metadata: { ...changed.sources.metadata, limit: 88 },
      },
    };
    await owner!.publishConfiguration(updated, saved.revision, ["sources"]);
    await page
      .getByRole("textbox", { name: "书目结果上限", exact: true })
      .fill("43");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.getByRole("alert").allTextContents())
      .toContainEqual(expect.stringContaining("配置已被其他操作修改"));
    await expect
      .poll(() =>
        page
          .getByRole("textbox", { name: "书目结果上限", exact: true })
          .inputValue(),
      )
      .toBe("501");
    expect((await owner!.read()).configuration.sources.metadata.limit).toBe(88);
    // Every setting saves where it changes, so the page holds no draft:
    // leaving it asks nothing, and reading the configuration again replaces
    // nothing unsaved.
    await tab("模型");
    await page.locator('[data-item^="model:"]').first().waitFor();
    expect(await offers.count()).toBe(0);
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    await page
      .getByRole("button", { name: /^文献库/ })
      .first()
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("view"))
      .not.toBe("set");
    expect(await page.getByRole("dialog").count()).toBe(0);
    await page.goto(`${w.origin}/?view=set&setting=system`);
    await page
      .getByRole("button", { name: "重新读取配置", exact: true })
      .click();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await tab("文献来源与 PDF");
    await expect
      .poll(() =>
        page
          .getByRole("textbox", { name: "书目结果上限", exact: true })
          .inputValue(),
      )
      .toBe("88");
    // There is no “凭据” section: keys sit beside their services and sources.
    expect(
      await page.getByRole("link", { name: "凭据", exact: true }).count(),
    ).toBe(0);
    // The configuration changed outside this page above; wait for the directory to be read again.
    const reread = page.waitForResponse((r) =>
      r.url().includes("/api/configuration/sources"),
    );
    await tab("系统");
    await tab("文献来源与 PDF");
    await reread;
    const directory = page.getByRole("region", {
      name: "文献来源",
      exact: true,
    });
    const core = directory.getByRole("row").filter({ hasText: "CORE" });
    await core.getByRole("button", { name: /缺少 API Key/ }).click();
    const syntheticSecret = "synthetic-ui-secret-never-returned";
    const secret = directory.locator(".source-secret input").first();
    await secret.fill(syntheticSecret);
    await directory.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(() => directory.getByRole("status").allTextContents())
      .toContainEqual(expect.stringContaining("已保存"));
    expect(await secret.inputValue()).toBe("");
    await expect.poll(() => core.textContent()).toContain("API Key 已配置");
    expect(await page.locator("body").textContent()).not.toContain(
      syntheticSecret,
    );
    expect(
      await page.evaluate(() => JSON.stringify(localStorage)),
    ).not.toContain(syntheticSecret);
    expect(
      await page.evaluate(
        () => `${location.href}\n${JSON.stringify(history.state)}`,
      ),
    ).not.toContain(syntheticSecret);
    await tab("系统");
    expect(await runtime.textContent()).toContain("重启服务后生效");
    expect(await note.textContent()).toContain("core");
    expect(await runtime.getAttribute("data-state")).toBe("restart-required");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
