import { expect, it } from "vitest";
import type { Page } from "playwright";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { offlineProbeSeams } from "../../server/test/offline-sources.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
async function select(
  scope: Page | ReturnType<Page["locator"]>,
  page: Page,
  label: string,
  option: string,
) {
  await scope
    .getByRole("button", { name: new RegExp(label) })
    .and(page.locator('[aria-haspopup="listbox"]'))
    .click();
  await page.getByRole("option", { name: option, exact: true }).click();
}
it("preserves source parameters and runtime sections, rejects incomplete settings, and only probes saved configuration after confirmation", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  const w = await nextWorkspace({
    path: "/?view=set&setting=sources",
    ready: 'label:has-text("书目结果上限")',
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      const initial = await owner.read();
      await owner.publishConfiguration(
        {
          ...initial.configuration,
          sources: {
            ...initial.configuration.sources,
            metadata: {
              ...initial.configuration.sources.metadata,
              mode: "custom",
              providers: ["openalex", "crossref"],
            },
            acquisition: {
              ...initial.configuration.sources.acquisition,
              mode: "custom",
              providers: ["core"],
            },
          },
        },
        initial.revision,
        ["sources"],
      );
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      read: (s) => owner.read(s),
      status: (s) => owner.status(s),
      publishConfiguration: (c, r, sections, s) =>
        owner.publishConfiguration(c, r, sections, s),
      credential: (e, r, s) => owner.credential(e, r, s),
      sourceOperation: (operation, value, s) =>
        executeConfiguration(owner, operation, value, s, offlineProbeSeams),
    }),
  });
  try {
    const page = w.page,
      providers = (await owner!.read()).configuration.providers,
      models = (await owner!.read()).configuration.models;
    const save = async (name: string) => {
      const r = page.waitForResponse((r) =>
        r.url().includes("/api/configuration/publish-json"),
      );
      await page.getByRole("button", { name, exact: true }).click();
      expect((await r).status()).toBe(200);
    };
    const tab = async (name: string) =>
      page
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link", { name, exact: true })
        .click();
    /**
     * A number in a row saves as it is left (page specs “设置 → 保存”). Just
     * after the directory saved on its own the first try meets the newer
     * revision; the limit did not move there, so it is saved over it.
     */
    const limit = async (value: string, saved = Number(value)) => {
      const r = page.waitForResponse(
        (r) =>
          r.url().includes("/api/configuration/publish-json") &&
          r.status() === 200,
      );
      await page
        .getByRole("textbox", { name: "书目结果上限", exact: true })
        .fill(value);
      await page.keyboard.press("Enter");
      await r;
      await expect
        .poll(async () => (await sources()).metadata.limit)
        .toBe(saved);
    };
    // Sources are chosen and configured in the directory; each change saves at once.
    const directory = page.getByRole("region", {
      name: "文献来源",
      exact: true,
    });
    const row = (name: string) =>
      directory.getByRole("row").filter({ hasText: name }).first();
    const sources = async () => (await owner!.read()).configuration.sources;
    const wos = directory.getByRole("checkbox", {
      name: "Web of Science：主题检索",
      exact: true,
    });
    await wos.focus();
    await page.keyboard.press("Space");
    await expect
      .poll(async () => [...(await sources()).metadata.providers].sort())
      .toEqual(["crossref", "openalex", "web-of-science"]);
    await row("Web of Science").locator(".source-config-toggle").click();
    const editor = directory.locator(".source-editor");
    await select(editor, page, "产品", "Expanded");
    await editor
      .getByRole("textbox", { name: "数据库", exact: true })
      .fill("WOS-Synthetic");
    await editor
      .getByRole("textbox", { name: "版本", exact: true })
      .fill("2026");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(async () => (await sources()).metadata.web_of_science)
      .toMatchObject({
        product: "expanded",
        database: "WOS-Synthetic",
        edition: "2026",
      });
    // The limit row keeps what the directory saved.
    await limit("37");
    expect(await sources()).toMatchObject({
      metadata: {
        mode: "custom",
        providers: expect.arrayContaining([
          "openalex",
          "crossref",
          "web-of-science",
        ]),
        limit: 37,
        web_of_science: { product: "expanded", database: "WOS-Synthetic" },
      },
      acquisition: { mode: "custom", providers: ["core"] },
    });
    await directory
      .getByRole("tablist", { name: "PDF 来源方式" })
      .getByRole("tab", { name: "自动", exact: true })
      .click();
    await expect
      .poll(async () => (await sources()).acquisition)
      .toMatchObject({ mode: "auto", providers: [] });
    // Below one is not a limit: the box keeps to its least, one.
    await limit("0", 1);
    await limit("37");
    // Changed and put back while the first is still being saved: both go.
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    await page.route(/configuration\/publish-json/u, async (route) => {
      await held;
      await route.continue();
    });
    const box = page.getByRole("textbox", {
      name: "书目结果上限",
      exact: true,
    });
    const first = page.waitForRequest(/configuration\/publish-json/u);
    await box.fill("52");
    await page.keyboard.press("Enter");
    await first;
    const second = page.waitForRequest(/configuration\/publish-json/u);
    await box.fill("37");
    await page.keyboard.press("Enter");
    release();
    await second;
    await page.unrouteAll({ behavior: "wait" });
    await expect.poll(async () => (await sources()).metadata.limit).toBe(37);
    expect(await box.inputValue()).toBe("37");
    // A source missing a required value says so on its row until it is filled.
    await expect
      .poll(() => row("Unpaywall").textContent())
      .toContain("缺少联系邮箱");
    await row("Unpaywall").locator(".source-config-toggle").click();
    await editor
      .getByRole("textbox", { name: "联系邮箱", exact: true })
      .fill("research@example.org");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(async () => (await sources()).acquisition.unpaywall)
      .toMatchObject({ contact_email: "research@example.org" });
    await expect
      .poll(() => row("Unpaywall").textContent())
      .toContain("联系邮箱已配置");
    const saved = await owner!.read();
    expect(saved.configuration.providers).toEqual(providers);
    expect(saved.configuration.models).toEqual(models);
    // The browser lives with getting PDFs, the parser with the full text;
    // each is edited in its row and saved there.
    const profileRow = page.locator('[data-item="browser.profile"]');
    const editProfile = async (value: string) => {
      await page
        .getByRole("button", { name: "浏览器个人资料", exact: true })
        .click();
      const form = page.getByRole("group", { name: "浏览器个人资料" });
      await form
        .getByRole("textbox", { name: "浏览器个人资料", exact: true })
        .fill(value);
      await form.getByRole("button", { name: "保存", exact: true }).click();
      return form;
    };
    await editProfile("web-fixture");
    await expect
      .poll(() => profileRow.locator(".ui-row-value").textContent())
      .toContain("web-fixture");
    await tab("全文处理");
    await page.getByRole("button", { name: "MinerU", exact: true }).click();
    const parser = page.getByRole("group", { name: "解析服务" });
    await parser
      .getByRole("textbox", { name: "MinerU 服务地址", exact: true })
      .fill("http://127.0.0.1:8000");
    await parser.locator(".ui-choice", { hasText: "本机" }).click();
    await parser
      .getByRole("textbox", { name: "MinerU 模型", exact: true })
      .fill("synthetic-parser");
    await save("保存");
    await expect
      .poll(async () => (await owner!.read()).configuration.parsing)
      .toMatchObject({
        base_url: "http://127.0.0.1:8000",
        connection_mode: "loopback",
        model_identity: "synthetic-parser",
      });
    const runtime = await owner!.read();
    expect(runtime.configuration).toMatchObject({
      browser: { profile: "web-fixture" },
    });
    expect(runtime.configuration.sources).toEqual(saved.configuration.sources);
    await owner!.publishConfiguration(
      {
        ...runtime.configuration,
        browser: {
          ...runtime.configuration.browser,
          profile: "external-change",
        },
      },
      runtime.revision,
      ["browser"],
    );
    // Changed elsewhere meanwhile: the save is refused, the row says why,
    // and what was typed stays.
    await tab("文献来源与 PDF");
    const conflicted = await editProfile("draft-after-conflict");
    await expect
      .poll(() => conflicted.getByRole("alert").allTextContents())
      .toContainEqual(expect.stringContaining("配置已被其他操作修改"));
    expect(
      await conflicted
        .getByRole("textbox", { name: "浏览器个人资料", exact: true })
        .inputValue(),
    ).toBe("draft-after-conflict");
    const probes: unknown[] = [];
    await page.route("**/api/configuration/probe?*", async (route) => {
      probes.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        json: {
          result:
            probes.length === 1
              ? { outcome: "passed", reason: null }
              : { outcome: "failed", reason: "model-authentication-rejected" },
        },
      });
    });
    const beforeProbe = (await owner!.read()).revision;
    // The parser is tested in its row under 全文处理, the browser model
    // under 获取 PDF.
    const results: string[] = [];
    for (const [section, name] of [
      ["全文处理", "测试 解析服务"],
      ["文献来源与 PDF", "测试 浏览器模型"],
    ] as const) {
      await tab(section);
      if (section === "全文处理")
        await page.getByRole("button", { name: "MinerU", exact: true }).click();
      await page.getByRole("button", { name, exact: true }).click();
      await page
        .getByRole("dialog", { name: "测试连接" })
        .getByRole("button", { name: "测试", exact: true })
        .click();
      await expect
        .poll(() => page.locator(".configuration-probe [role=status]").count())
        .toBe(1);
      results.push(
        (await page
          .locator(".configuration-probe [role=status]")
          .textContent())!,
      );
    }
    expect(probes).toEqual([
      { owner: "parse", target: null, image: false },
      { owner: "browser-model", target: null, image: true },
    ]);
    expect(results).toEqual([
      "测试通过",
      "失败：模型服务拒绝了 API key，请在“模型服务”中检查该服务的密钥。",
    ]);
    expect((await owner!.read()).revision).toBe(beforeProbe);
    // Nothing unsaved is left on the model page: 重新读取配置 asks nothing.
    await tab("系统");
    await page
      .getByRole("button", { name: "重新读取配置", exact: true })
      .click();
    await tab("文献来源与 PDF");
    await expect
      .poll(() => profileRow.locator(".ui-row-value").textContent())
      .toContain("external-change");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
