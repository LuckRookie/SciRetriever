import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Route } from "playwright";
import { expect, it } from "vitest";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { startPortal } from "./portal-fixture.js";

/**
 * What the administrator provides and what a member chooses (page specs
 * “设置 → 模型”, “全文处理”; ADR 0082; technical 10, 10): the
 * administrator offers models and the parsing service with 向成员提供; a
 * member sees them beside their own services in one list, chooses per work
 * or leaves a work to the default, and the page words where each model
 * comes from. A member's own services are remote only and stay theirs.
 */
const shots = process.env.SCIRETRIEVER_WEB_F7_SHOTS;
async function shoot(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}
const card = (page: Page) => page.locator(".auth-main");
async function signIn(page: Page, username: string, password: string) {
  await page.getByLabel("用户名", { exact: true }).fill(username);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "进入文献库" }).click();
}
const settings = (page: Page, origin: string, section: string) =>
  page.goto(`${origin}/?view=set&setting=${section}`);
const assignments = (page: Page) =>
  page.getByRole("group", { name: "模型分配", exact: true });
/** A work's row in 模型分配, by its name; the innermost, not the fold it may be in. */
const work = (page: Page, name: string) =>
  assignments(page)
    .locator(".ui-item")
    .filter({ has: page.getByRole("button", { name, exact: true }) })
    .last();
/** The line the works without a model of their own share. */
const others = (page: Page) =>
  assignments(page).locator('[data-item="assign-others"]');
const foldOthers = (page: Page) =>
  others(page).getByRole("button", { name: /^(其他|各项)工作$/u });
/** The works with a line of their own, top to bottom. */
const apart = (page: Page) =>
  assignments(page).evaluate((group) =>
    [...group.children].map(
      (item) => item.querySelector(".ui-row-name")?.textContent,
    ),
  );
/**
 * Chooses an entry of a setting row's menu and waits for its save; a save
 * over a revision saved meanwhile goes again over the newer one.
 */
async function choose(page: Page, row: string, option: RegExp | string) {
  const saved = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/configuration/publish-json" &&
      r.status() === 200,
  );
  await page.getByRole("button", { name: row, exact: true }).click();
  await page.getByRole("menuitemradio", { name: option }).click();
  await saved;
}

it("lets the administrator provide models and parsing, and a member choose them per work beside their own remote services, worded by where each comes from (page specs “设置 → 模型”, “全文处理”)", async () => {
  const portal = await startPortal([
    "",
    "[providers.sys]",
    'api = "openai-chat-completions"',
    'base_url = "http://127.0.0.1:9/v1"',
    "",
    '[models."sys/text"]',
    "shared = true",
    "",
    '[models."sys/vision"]',
    'reasoning = "high"',
    "image = true",
    "shared = true",
    "",
    '[models."sys/private"]',
    "",
    "[defaults]",
    'model = "sys/text"',
    "",
    "[proofread]",
    'model = "sys/vision"',
    "",
    "[parsing]",
    'base_url = "http://127.0.0.1:9"',
    'connection_mode = "loopback"',
    'model_identity = "synthetic-parser"',
    "shared = true",
  ]);
  const errors: string[] = [];
  try {
    const adminContext = await portal.browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const admin = await adminContext.newPage();
    admin.on("pageerror", (error) => errors.push(error.message));
    await admin.goto(portal.origin);
    await signIn(admin, "admin", WORKBENCH_TEST_PASSWORD);
    await admin.waitForURL((url) => url.pathname === "/");
    await settings(admin, portal.origin, "members");
    const people = admin.getByRole("group", { name: "成员", exact: true });
    const before = new Set(await readdir(portal.dataRoot));
    await people.getByRole("button", { name: "新建成员", exact: true }).click();
    const form = admin.getByRole("group", { name: "新建成员" });
    await form.getByLabel("用户名").fill("reader");
    await form.getByLabel("初始密码").fill("initial-pass-1");
    await form.getByLabel("再输一次").fill("initial-pass-1");
    await form.getByRole("button", { name: "新建", exact: true }).click();
    await people.locator('[data-item="member:reader"]').waitFor();
    const layer = join(
      portal.dataRoot,
      (await readdir(portal.dataRoot)).find((name) => !before.has(name))!,
      ".sciretriever",
      "config.toml",
    );

    // The administrator's page: services by name, 向成员提供 on each model.
    await settings(admin, portal.origin, "models");
    const privateRow = admin.locator('[data-item="model:sys/private"]');
    await privateRow.waitFor();
    expect(
      await admin
        .getByRole("switch", { name: "向成员提供 private", exact: true })
        .isChecked(),
    ).toBe(false);
    expect(
      await admin
        .getByRole("switch", { name: "向成员提供 vision", exact: true })
        .isChecked(),
    ).toBe(true);
    expect(await work(admin, "默认模型").textContent()).toContain("textsys");
    // A work with a model of its own has a line; the rest share one, which
    // counts those on the default and the browser, off here, apart.
    expect(await apart(admin)).toEqual(["默认模型", "全文校订", "其他工作"]);
    expect(await others(admin).textContent()).toContain(
      "4 项使用默认模型，1 项未启用",
    );
    expect(await work(admin, "摘要与分析").count()).toBe(0);
    await foldOthers(admin).click();
    expect(await work(admin, "摘要与分析").textContent()).toContain(
      "默认（text）",
    );
    expect(await work(admin, "浏览器获取 PDF").count()).toBe(1);

    const memberContext = await portal.browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const member = await memberContext.newPage();
    member.on("pageerror", (error) => errors.push(error.message));
    await member.goto(portal.origin);
    await signIn(member, "reader", "initial-pass-1");
    await card(member).getByRole("heading", { name: "设置新密码" }).waitFor();
    await member.getByLabel("当前密码").fill("initial-pass-1");
    await member.getByLabel("新密码", { exact: true }).fill("member-pass-22");
    await member.getByLabel("再输一次").fill("member-pass-22");
    await member.getByRole("button", { name: "保存并进入" }).click();
    await member.waitForURL((url) => url.pathname === "/");
    await member.getByLabel("主导航").waitFor();

    // The member's page: what the administrator chose, said as such; no
    // browser row; the offered models read only; the private one absent.
    await settings(member, portal.origin, "models");
    await work(member, "默认模型").waitFor();
    expect(await work(member, "默认模型").textContent()).toContain(
      "管理员默认（text）",
    );
    expect(await work(member, "全文校订").textContent()).toContain(
      "管理员设定（vision）",
    );
    expect(await apart(member)).toEqual(["默认模型", "全文校订", "其他工作"]);
    expect(await others(member).textContent()).toContain("4 项使用默认模型");
    await foldOthers(member).click();
    expect(await work(member, "摘要与分析").textContent()).toContain(
      "默认（text）",
    );
    expect(await work(member, "浏览器获取 PDF").count()).toBe(0);
    const offered = member.getByRole("group", { name: "管理员提供的模型" });
    expect(await offered.textContent()).toContain("计入本月额度");
    expect(
      await member.locator('[data-item="model:shared:sys/private"]').count(),
    ).toBe(0);
    expect(await member.getByRole("switch").count()).toBe(0);
    await offered.getByRole("button", { name: "vision", exact: true }).click();
    const details = member.getByRole("group", { name: "模型 vision" });
    expect(await details.textContent()).toContain("计入本月 Agents 额度");
    expect(await details.getByRole("button").count()).toBe(0);
    expect(await member.getByRole("button", { name: "应用配置" }).count()).toBe(
      0,
    );
    await shoot(member, "F21-member-models-offered");

    // The page header (page specs “设置 → 保存”), in each state a save
    // can be in; the service's answers are changed on the way.
    const applying = member.locator(".apply-configuration");
    const patched = (path: string, changes: object) =>
      [
        (url: URL) => url.pathname === path,
        async (route: Route) => {
          const response = await route.fetch();
          const body = (await response.json()) as { result: object };
          await route.fulfill({
            response,
            json: { ...body, result: { ...body.result, ...changes } },
          });
        },
      ] as const;
    const idle = {
      queued: 0,
      running: 0,
      foreground: 0,
      probes: 0,
      browser_transfers: 0,
    };
    for (const [name, state, text, button] of [
      [
        "waiting",
        { state: "pending", blockers: { ...idle, running: 2 } },
        "当前任务结束后生效",
        0,
      ],
      ["now", { state: "pending", blockers: idle }, "正在应用…", 0],
      [
        "failed",
        { state: "failed", reason: "模型服务 mine 没有填密钥。" },
        "尚未应用：模型服务 mine 没有填密钥。应用配置",
        1,
      ],
      ["stopped", { state: "failed", reason: null }, "应用失败应用配置", 1],
      ["person", { state: "idle" }, "应用配置", 1],
    ] as const) {
      const answers = [
        patched("/api/configuration/apply", state),
        patched("/api/configuration/sources", { restart_required: true }),
      ];
      for (const [url, answer] of answers) await member.route(url, answer);
      await settings(member, portal.origin, "models");
      await expect.poll(() => applying.textContent()).toBe(text);
      expect(await applying.getByRole("button").count()).toBe(button);
      await shoot(member, `apply-${name}`);
      await member.unrouteAll({ behavior: "wait" });
    }
    await settings(member, portal.origin, "models");
    await work(member, "默认模型").waitFor();
    expect(await applying.count()).toBe(0);

    // Opened anew, the page has the works on the default model folded.
    await foldOthers(member).click();
    await work(member, "文献标注").waitFor();

    // The menu: the default first, then the sources; a model that cannot
    // read images is grey for 全文校订 and says why.
    await member.getByRole("button", { name: "全文校订", exact: true }).click();
    const menu = member.getByRole("menu", { name: "全文校订" });
    expect(
      await menu.getByRole("menuitemradio").first().textContent(),
    ).toContain("使用默认模型");
    expect(await menu.textContent()).toContain("计入本月额度");
    const text = menu.getByRole("menuitemradio", { name: /^text/u });
    expect(await text.getAttribute("aria-disabled")).toBe("true");
    expect(await text.textContent()).toContain("不支持图像输入");
    await member.keyboard.press("Escape");

    // Chosen for one work, an offered model is saved as the shared one.
    await choose(member, "文献标注", /^vision/u);
    await expect
      .poll(() => work(member, "文献标注").textContent())
      .toContain("vision管理员提供");
    expect(await readFile(layer, "utf8")).toContain("shared:sys/vision");
    // It stays where it was chosen, the keyboard on it; closing the fold
    // gives it a line of its own.
    expect(await apart(member)).toEqual(["默认模型", "全文校订", "其他工作"]);
    expect(await others(member).textContent()).toContain("3 项使用默认模型");
    await expect
      .poll(() =>
        member.evaluate(() =>
          document.activeElement?.getAttribute("aria-label"),
        ),
      )
      .toBe("文献标注");
    await foldOthers(member).focus();
    await member.keyboard.press("Enter");
    await expect
      .poll(() => apart(member))
      .toEqual(["默认模型", "全文校订", "文献标注", "其他工作"]);
    await expect.poll(() => work(member, "摘要与分析").count()).toBe(0);
    await member.keyboard.press("Enter");
    await work(member, "摘要与分析").waitFor();

    // Their own service: remote only; added, its key beside it.
    await member
      .getByRole("button", { name: "添加我的模型服务", exact: true })
      .click();
    const adding = member.getByRole("group", { name: "新的模型服务" });
    await adding
      .getByRole("textbox", { name: "模型服务名称", exact: true })
      .fill("mine");
    // Meanwhile the choice above applies by itself: their library restarts,
    // and the page stays where it is with what is being filled in.
    const settled = async () => {
      await applying.getByText("正在应用…").waitFor({ timeout: 30_000 });
      await applying.waitFor({ state: "detached", timeout: 60_000 });
    };
    await settled();
    expect(new URL(member.url()).pathname).toBe("/");
    expect(
      await adding
        .getByRole("textbox", { name: "模型服务名称", exact: true })
        .inputValue(),
    ).toBe("mine");
    const address = adding.getByRole("textbox", {
      name: "模型服务地址",
      exact: true,
    });
    await address.fill("http://127.0.0.1:9000/v1");
    await adding.getByText("只能使用 https 的远程服务").first().waitFor();
    expect(
      await adding
        .getByRole("button", { name: "添加", exact: true })
        .isDisabled(),
    ).toBe(true);
    await address.fill("https://llm.example/v1");
    expect(await adding.getByText("只能使用 https 的远程服务").count()).toBe(0);
    await adding.getByRole("button", { name: "添加", exact: true }).click();
    const own = member.getByRole("group", { name: "mine 的服务设置" });
    await own.getByRole("button", { name: "填写", exact: true }).click();
    await own.getByLabel("mine 的密钥").fill("sk-not-a-real-key");
    await own
      .locator(".settings-secret")
      .getByRole("button", { name: "保存", exact: true })
      .click();
    await own.getByText("已保存", { exact: true }).waitFor();
    // With its key saved, 添加模型 asks the service for its models: answered
    // here by the page, so no request leaves the test; the name is typed.
    await member.route(
      (url) => url.pathname === "/api/configuration/provider-models",
      (route) =>
        route.fulfill({ status: 502, json: { code: "provider-unreachable" } }),
    );
    await member
      .getByRole("button", { name: "为 mine 添加模型", exact: true })
      .click();
    const model = member.getByRole("group", { name: "mine 的新模型" });
    await model
      .getByRole("combobox", { name: "mine 的新模型 的模型名", exact: true })
      .fill("m1");
    await model.getByRole("button", { name: "添加", exact: true }).click();
    await member.locator('[data-item="model:mine/m1"]').waitFor();
    // Their own default: the works without a choice follow it.
    await choose(member, "默认模型", /^m1/u);
    await expect
      .poll(() => work(member, "默认模型").textContent())
      .toContain("m1我的服务");
    await expect
      .poll(() => work(member, "摘要与分析").textContent())
      .toContain("默认（m1）");
    expect(
      await member.locator('[data-item="model:mine/m1"]').textContent(),
    ).toContain("用于默认模型、摘要与分析");
    await shoot(member, "F21-member-models-own");
    // It applies by itself, without a reload, and leaves nothing behind.
    await settled();
    await member.reload();
    await expect
      .poll(() => work(member, "默认模型").textContent(), { timeout: 30_000 })
      .toContain("m1我的服务");

    // The administrator's configuration is untouched by it.
    await settings(admin, portal.origin, "models");
    await privateRow.waitFor();
    expect(await admin.locator('[data-item="model:mine/m1"]').count()).toBe(0);
    // The administrator stops offering a model: the member's choice says so
    // and the work falls back to their default.
    const stopped = admin.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/publish-json",
    );
    await admin
      .getByRole("switch", { name: "向成员提供 vision", exact: true })
      .press("Space");
    expect((await stopped).status()).toBe(200);
    await expect
      .poll(
        async () => {
          await member.reload();
          await work(member, "文献标注").waitFor();
          return work(member, "文献标注").textContent();
        },
        { timeout: 30_000, interval: 1000 },
      )
      .toContain("管理员已停止提供，已改用默认（m1）");
    // 全文校订 chose nothing, but its default cannot read images: that is
    // not “使用默认模型”, so it keeps its line.
    expect(await work(member, "全文校订").textContent()).toContain("未设置");
    expect(await apart(member)).toEqual([
      "默认模型",
      "全文校订",
      "文献标注",
      "其他工作",
    ]);

    // Their own service goes once no work chooses its model, after asking.
    await member
      .getByRole("button", { name: "编辑服务 mine", exact: true })
      .click();
    const remove = member.getByRole("button", {
      name: "删除模型服务 mine",
      exact: true,
    });
    expect(await remove.isDisabled()).toBe(true);
    await choose(member, "默认模型", "使用管理员的默认");
    // Its settings stay open; 删除服务 is free now.
    await expect.poll(() => remove.isDisabled()).toBe(false);
    await remove.click();
    await member
      .getByRole("dialog", { name: "删除模型服务「mine」？" })
      .getByRole("button", { name: "删除", exact: true })
      .click();
    await expect
      .poll(() => member.locator('[data-item="model:mine/m1"]').count())
      .toBe(0);
    await expect
      .poll(() => work(member, "默认模型").textContent())
      .toContain("管理员默认（text）");

    // 解析服务: the administrator's while offered, counted against the
    // month; their own is remote only and becomes the one in use.
    await settings(member, portal.origin, "fulltext");
    const source = member.locator('[data-item="parsing.source"]');
    await source.waitFor();
    expect(await source.textContent()).toContain("管理员提供MinerU");
    expect(
      await member.getByRole("region", { name: "解析服务" }).textContent(),
    ).toContain("计入本月文件解析额度");
    await member
      .getByRole("button", { name: "使用的服务", exact: true })
      .click();
    await member.getByRole("menuitemradio", { name: /^我的服务/u }).click();
    // Not yet configured: its editor opens instead of saving.
    const parser = member.getByRole("group", {
      name: "我的解析服务",
      exact: true,
    });
    const parserAddress = parser.getByRole("textbox", {
      name: "MinerU 服务地址",
      exact: true,
    });
    await parserAddress.fill("http://127.0.0.1:8000");
    await parser.getByText("只能使用 https 的远程服务").first().waitFor();
    await parserAddress.fill("https://mineru.example/api");
    await parser
      .getByRole("textbox", { name: "MinerU 模型", exact: true })
      .fill("mineru-model");
    expect(await parser.getByRole("radio").count()).toBe(0);
    const parsed = member.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/publish-json",
    );
    await parser.getByRole("button", { name: "保存", exact: true }).click();
    expect((await parsed).status()).toBe(200);
    await shoot(member, "F21-member-fulltext-own");
    await member.reload();
    await source.waitFor();
    await expect.poll(() => source.textContent()).toContain("我的服务");
    expect(
      await member.locator('[data-item="parsing.own"]').textContent(),
    ).toContain("mineru.example");
    const saved = await readFile(layer, "utf8");
    expect(saved).toMatch(/"?source"? = "own"/u);
    expect(saved).toContain("https://mineru.example/api");
    // Back to the administrator's.
    await choose(member, "使用的服务", /^管理员提供/u);
    await expect.poll(() => source.textContent()).toContain("管理员提供");
    expect(await readFile(layer, "utf8")).toMatch(/"?source"? = "shared"/u);
    // No longer offered: the choice is grey and says why.
    await settings(admin, portal.origin, "fulltext");
    // It may fall in the moment the save before it is applied: the page
    // then sends it again.
    const refused: unknown[] = [];
    const unshare = admin.waitForResponse(async (r) => {
      if (new URL(r.url()).pathname !== "/api/configuration/publish-json")
        return false;
      if (r.status() === 200) return true;
      refused.push(await r.json().catch(() => r.status()));
      return false;
    });
    await admin
      .getByRole("switch", { name: "向成员提供解析服务", exact: true })
      .press("Space");
    await unshare.catch((cause: unknown) => {
      throw new Error(JSON.stringify(refused), { cause });
    });
    // Refused as it restarts, or just after under the page's old grant.
    for (const answer of refused)
      expect(["configuration-apply-busy", "authentication-required"]).toContain(
        (answer as { code?: unknown }).code,
      );
    await expect
      .poll(
        async () => {
          await member.reload();
          await source.waitFor();
          return source.textContent();
        },
        { timeout: 30_000, interval: 1000 },
      )
      .toContain("管理员已停止提供");
    await member
      .getByRole("button", { name: "使用的服务", exact: true })
      .click();
    const offeredParsing = member.getByRole("menuitemradio", {
      name: /^管理员提供/u,
    });
    expect(await offeredParsing.getAttribute("aria-disabled")).toBe("true");
    expect(await offeredParsing.textContent()).toContain("管理员未提供");
    await member.keyboard.press("Escape");
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);
