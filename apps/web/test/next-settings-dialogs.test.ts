import { expect, it } from "vitest";
import type { Page } from "playwright";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/** The pen's colour as the browser resolves it, for comparing text buttons. */
const penColour = (page: Page) =>
  page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--blue)";
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });

it("groups the settings, lands old addresses, keeps keys beside their services, saves a row as it changes, and rebuilds the full-text index from 系统 (page specs “设置”)", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      const initial = await owner.read();
      await owner.publishConfiguration(
        {
          ...initial.configuration,
          providers: {},
          models: {},
          analyze: { ...initial.configuration.analyze, model: null },
          browser: { ...initial.configuration.browser, model: null },
        },
        initial.revision,
        ["providers", "models", "analyze", "browser"],
      );
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      read: (signal) => owner.read(signal),
      status: (signal) => owner.status(signal),
      publishConfiguration: (configuration, revision, sections, signal) =>
        owner.publishConfiguration(configuration, revision, sections, signal),
      credential: (edit, revision, signal) =>
        owner.credential(edit, revision, signal),
      sourceOperation: (operation, value, signal) =>
        executeConfiguration(owner, operation, value, signal),
    }),
  });
  try {
    const page = w.page;
    const navigation = page.getByRole("navigation", { name: "设置分区" });
    const link = (name: string) =>
      navigation.getByRole("link", { name, exact: true });
    // Page specs “设置 → 结构”: three groups; a single-library service has
    // no 成员. The group names are quiet words, not links or buttons.
    expect(await navigation.getByRole("link").allTextContents()).toEqual([
      "账号",
      "外观与阅读",
      "模型",
      "全文处理",
      "Agent 与扩展",
      "文献来源与 PDF",
      "网络",
      "系统",
    ]);
    expect(
      await navigation.locator(".settings-nav-label").allTextContents(),
    ).toEqual(["个人", "文献库", "管理"]);
    expect(await navigation.getByRole("button").count()).toBe(0);
    // Group names hang left; their sections are indented under them.
    const [label, item] = await Promise.all([
      navigation.locator(".settings-nav-label").first().boundingBox(),
      link("账号").boundingBox(),
    ]);
    expect(item!.x - label!.x).toBe(12);
    expect(await link("账号").getAttribute("aria-current")).toBe("page");
    // The signed-in devices are part of 账号, not the page's foot.
    await page.getByRole("region", { name: "登录的设备" }).waitFor();
    expect(await page.locator(".settings-browsers").count()).toBe(0);

    // Addresses of the earlier sections land on their new homes.
    for (const [old, label] of [
      ["sources", "文献来源与 PDF"],
      ["parser", "全文处理"],
      ["archive", "全文处理"],
      ["cred", "模型"],
      ["paths", "系统"],
      ["status", "系统"],
      ["advanced", "系统"],
    ] as const) {
      await page.goto(`${w.origin}/?view=set&setting=${old}`);
      await expect
        .poll(() =>
          navigation
            .locator('[aria-current="page"]')
            .textContent()
            .catch(() => ""),
        )
        .toBe(label);
    }
    expect(await page.getByRole("link", { name: "凭据" }).count()).toBe(0);

    // A model service in one place (page specs “设置 → 模型”): its name
    // and address over its models; 编辑服务 opens the protocol, address
    // and key; the key only once the service exists.
    await link("模型").click();
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    const adding = page.getByRole("group", { name: "新的模型服务" });
    await adding
      .getByRole("textbox", { name: "模型服务名称", exact: true })
      .fill("synthetic-service");
    await adding
      .getByRole("textbox", { name: "模型服务地址", exact: true })
      .fill("https://provider.example.test/v1");
    // A key cannot be stored for a service that is not saved yet.
    expect(await adding.getByRole("button", { name: "填写" }).count()).toBe(0);
    // The editor's save sits at its bottom right, inside the list's block.
    const add = adding.getByRole("button", { name: "添加", exact: true });
    expect(await add.getAttribute("data-variant")).toBe("primary");
    const services = page.getByRole("group", { name: "模型服务", exact: true });
    const [block, button] = await Promise.all([
      services.boundingBox(),
      add.boundingBox(),
    ]);
    expect(block!.x + block!.width - (button!.x + button!.width)).toBeLessThan(
      40,
    );
    const published = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/publish-json",
    );
    await add.click();
    expect((await published).status()).toBe(200);
    await expect
      .poll(async () => (await owner!.read()).configuration.providers)
      .toHaveProperty(["synthetic-service"]);
    // No page-wide save: nothing waits to be saved.
    expect(
      await page.getByRole("button", { name: /保存模型服务/u }).count(),
    ).toBe(0);
    const service = page.getByRole("group", {
      name: "synthetic-service 的服务设置",
    });
    await page
      .getByRole("button", { name: "为 synthetic-service 添加模型" })
      .click();
    const model = page.getByRole("group", {
      name: "synthetic-service 的新模型",
    });
    await model
      .getByRole("combobox", {
        name: "synthetic-service 的新模型 的模型名",
        exact: true,
      })
      .fill("remote-model");
    await model.getByRole("button", { name: "添加", exact: true }).click();
    await expect
      .poll(async () => (await owner!.read()).configuration.models)
      .toHaveProperty(["synthetic-service/remote-model"]);
    // The model is a row of its service; untested, its dot says so.
    const row = page.locator(
      '[data-item="model:synthetic-service/remote-model"]',
    );
    await row.waitFor();
    expect(
      await row.locator(".settings-model-state").getAttribute("aria-label"),
    ).toBe("未测试");
    // The key: only “已保存” or “未填写”, never the value.
    await page
      .getByRole("button", { name: "编辑服务 synthetic-service", exact: true })
      .click();
    expect(await service.locator(".settings-secret-state").textContent()).toBe(
      "未填写",
    );
    expect(
      await page.locator(".settings-service-head").first().textContent(),
    ).toContain("未填密钥");
    const secret = "synthetic-service-key-never-shown";
    await service.getByRole("button", { name: "填写", exact: true }).click();
    await service
      .getByLabel("synthetic-service 的密钥", { exact: true })
      .fill(secret);
    const stored = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/credential",
    );
    await service
      .locator(".settings-secret")
      .getByRole("button", { name: "保存", exact: true })
      .click();
    expect((await stored).status()).toBe(200);
    await expect
      .poll(() => service.locator(".settings-secret-state").textContent())
      .toBe("已保存");
    await expect
      .poll(() => page.locator(".settings-service-head").first().textContent())
      .not.toContain("未填密钥");
    expect(await page.locator("body").textContent()).not.toContain(secret);
    expect(JSON.stringify(await owner!.status())).toContain(
      "synthetic-service",
    );

    // 文献标注: setting rows; a number saves when it is left, “已保存”
    // shows beside it, and no block has a save of its own.
    await link("全文处理").click();
    const tagging = page.getByRole("region", { name: "文献标注" });
    const rows = tagging.locator(".ui-row");
    expect(await rows.locator(".ui-row-name").allTextContents()).toEqual([
      "每篇标签上限",
      "候选标签数量每个主题交给模型挑选的候选标签数",
      "补标批量为已有文献补标签时每批的篇数",
    ]);
    expect(await tagging.getByRole("button", { name: /保存/u }).count()).toBe(
      0,
    );
    // A row is 50 high; the name keeps its width; the values end on one edge.
    const boxes = await rows.evaluateAll((elements) =>
      elements.map((row) => {
        const name = row.querySelector(".ui-row-name")!.getBoundingClientRect(),
          field = row.querySelector(".ui-number")!.getBoundingClientRect();
        return {
          height: row.getBoundingClientRect().height,
          name: name.width,
          right: Math.round(field.right),
        };
      }),
    );
    for (const box of boxes) {
      expect(box.height).toBe(50);
      expect(box.name).toBeGreaterThan(60);
    }
    expect(new Set(boxes.map((box) => box.right)).size).toBe(1);
    const saved = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/publish-json",
    );
    await page
      .getByRole("textbox", { name: "每篇标签上限", exact: true })
      .fill("11");
    await page.keyboard.press("Enter");
    expect((await saved).status()).toBe(200);
    await tagging
      .locator('[data-item="tags.max_per_literature"] .ui-save-note', {
        hasText: "已保存",
      })
      .waitFor();
    await expect
      .poll(
        async () => (await owner!.read()).configuration.tags.max_per_literature,
      )
      .toBe(11);

    // 系统: an aside's text button is quiet ink, not the pen.
    await link("系统").click();
    const refresh = page
      .getByRole("region", { name: "运行状态" })
      .getByRole("button", { name: "刷新", exact: true });
    expect(
      await refresh.evaluate((button) => getComputedStyle(button).color),
    ).not.toBe(await penColour(page));
    // 运行状态: the line above says only the conclusion; each line is named
    // for people, the internal names only go out by “复制诊断信息”.
    const state = page.getByRole("region", { name: "运行状态" });
    const names = await state
      .getByRole("group", { name: "运行状态" })
      .locator(".ui-row-name")
      .allTextContents();
    expect(names[0]).toMatch(/^(有 \d+ 项需要配置|配置与运行中的一致)/u);
    expect(names.filter((name) => /解析/u.test(name))).toEqual(["解析服务"]);
    expect(names).toContain("摘要与分析（正文）");
    expect(names.join("\n")).not.toMatch(/mineru|content|reference|catalog/u);
    expect(await state.innerText()).not.toMatch(/mineru|技术详情/u);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
    await state
      .getByRole("button", { name: "复制诊断信息", exact: true })
      .click();
    await page.locator(".ui-toast", { hasText: "已复制诊断信息" }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/^status: parsing\/mineru:pipeline · /mu);
    expect(copied).toMatch(/^configuration_revision: \S+$/mu);
    // The maintenance tools are gone (CLI and MCP keep them); the full-text
    // index rebuild stays, asked once and reported in its own row.
    expect(await page.getByRole("group", { name: "维护工具" }).count()).toBe(0);
    const index = page.getByRole("region", { name: "全文索引" });
    let rebuilds = 0;
    page.on("request", (request) => {
      if (request.url().includes("rebuild-index")) rebuilds++;
    });
    await index
      .getByRole("button", { name: "重建全文索引", exact: true })
      .click();
    expect(rebuilds).toBe(0);
    await page
      .getByRole("dialog", { name: "重建全文索引？" })
      .getByRole("button", { name: "重建全文索引", exact: true })
      .click();
    await expect
      .poll(() => index.getByRole("status").textContent(), { timeout: 20_000 })
      .toContain("全文索引已重建");
    expect(rebuilds).toBe(1);

    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("gives each dialog one primary button that names the action and its count, with rare parameters folded", async () => {
  let owner: TypeScriptConfigurationOwner;
  const w = await nextWorkspace({
    path: "/?view=lib&sort=title-asc",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      // coreProcessingFixture starts offline (metadata providers=[]), which
      // disables “开始查找” (61fa064e). Publish one saved metadata source after
      // env.app has loaded so Discovery names it without making real requests.
      const initial = await owner.read();
      await owner.publishConfiguration(
        {
          ...initial.configuration,
          sources: {
            ...initial.configuration.sources,
            metadata: {
              ...initial.configuration.sources.metadata,
              mode: "custom",
              providers: ["crossref"],
            },
          },
        },
        initial.revision,
        ["sources"],
      );
    },
    configuration: () => ({
      runtime_revision: "",
      read: (signal) => owner.read(signal),
      status: (signal) => owner.status(signal),
      publishConfiguration: (configuration, revision, sections, signal) =>
        owner.publishConfiguration(configuration, revision, sections, signal),
      credential: (edit, revision, signal) =>
        owner.credential(edit, revision, signal),
      sourceOperation: (operation, value, signal) =>
        executeConfiguration(owner, operation, value, signal),
    }),
  });
  try {
    const page = w.page;
    const rows = page.locator(".paper-row");
    for (const n of [0, 1]) {
      await rows.nth(n).focus();
      await page.keyboard.press("Space");
    }
    await page
      .getByRole("region", { name: "文献选择" })
      .getByRole("button", { name: /^获取 PDF/u })
      .click();
    const acquire = page.getByRole("dialog", { name: "获取 PDF", exact: true });
    await acquire.locator(".acquire-scope").waitFor();
    const primary = acquire.locator('.ui-button[data-variant="primary"]');
    await expect.poll(() => primary.count()).toBe(1);
    expect(await primary.textContent()).toMatch(/^获取 \d+ 篇$/u);
    expect(await acquire.textContent()).not.toMatch(/确认执行|确认启动/u);
    // Attempts, retries and what to do when blocked are folded away.
    const advanced = acquire.getByRole("button", {
      name: "高级选项",
      exact: true,
    });
    expect(await advanced.getAttribute("aria-expanded")).toBe("false");
    expect(
      await acquire.getByLabel("尝试上限", { exact: true }).isVisible(),
    ).toBe(false);
    await advanced.click();
    await acquire.getByLabel("尝试上限", { exact: true }).waitFor();
    await acquire.getByRole("button", { name: "取消", exact: true }).click();

    // Discovery names the sources it will ask, and starts with “开始查找”.
    await page.goto(`${w.origin}/?view=disc&way=topic`);
    await page
      .getByRole("textbox", { name: "主题或检索式" })
      .fill("synthetic spectroscopy");
    // Years and scan limits do not step: no plus and minus (rule 11).
    expect(
      await page
        .locator(".intake-card .ui-number")
        .filter({ has: page.getByRole("button", { name: "增加" }) })
        .count(),
    ).toBe(0);
    await page.getByRole("button", { name: "开始查找", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "确认发现文献" });
    const start = confirm.locator('.ui-button[data-variant="primary"]');
    expect(await start.count()).toBe(1);
    expect(await start.textContent()).toBe("开始查找");
    await expect
      .poll(() => confirm.textContent())
      .toMatch(/使用服务：(?!已配置的文献来源)\S/u);
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("shows one page for an invalid address with the way back to the library, and opens the library for a removed page", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const invalid = "/?literature=not-a-literature&reader=text";
    await page.goto(`${w.origin}${invalid}`);
    const notFound = page.locator(".page-not-found");
    await notFound.waitFor();
    expect(await notFound.getByRole("heading").textContent()).toBe(
      "未找到此页面",
    );
    expect(await notFound.textContent()).toContain(
      "地址可能有误，或该内容已不存在。",
    );
    // The invalid parameters are never written back to the reader.
    expect(await page.locator("main").textContent()).not.toContain(
      "not-a-literature",
    );
    // The site's sidebar stays.
    await page.getByLabel("主导航").waitFor();
    const back = notFound.getByRole("button", {
      name: "回到文献库",
      exact: true,
    });
    expect(await back.evaluate((b) => getComputedStyle(b).color)).toBe(
      await penColour(page),
    );
    await back.click();
    await page.locator('[aria-label="文献列表"] .paper-row').first().waitFor();
    const url = new URL(page.url());
    expect(url.searchParams.get("view")).toBe("lib");
    expect(url.searchParams.has("literature")).toBe(false);
    expect(url.searchParams.has("reader")).toBe(false);
    // A removed page's address (洞察, 2026-12-13) opens the library instead.
    await page.goto(`${w.origin}/?view=ins&scope=all`);
    await page.locator('[aria-label="文献列表"] .paper-row').first().waitFor();
    expect(await page.locator(".page-not-found").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
