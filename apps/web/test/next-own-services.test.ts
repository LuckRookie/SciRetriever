import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { startPortal } from "./portal-fixture.js";

/**
 * A member's own services (page specs “设置”; technical 10, 10): 模型服务
 * and 解析服务 each choose the unified configuration or the member's own;
 * their own is editable with the administrator's blocks, saved to their
 * layer and applied to their library alone; back to the unified one asks
 * first.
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
const pick = async (page: Page, label: RegExp, option: string) => {
  await page
    .getByRole("button", { name: label })
    .and(page.locator('[aria-haspopup="listbox"]'))
    .click();
  await page.getByRole("option", { name: option, exact: true }).click();
};

it("lets a member bring their own Agents and parsing services, apply them to their library alone, and go back to the unified configuration after asking (page specs “设置”)", async () => {
  const portal = await startPortal();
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
    await settings(admin, portal.origin, "account");
    await admin.getByRole("button", { name: "新建账号" }).click();
    const form = admin.getByRole("group", { name: "新建账号" });
    await form.getByLabel("用户名").fill("reader");
    await form.getByLabel("初始密码").fill("initial-pass-1");
    await form.getByLabel("再输一次").fill("initial-pass-1");
    await form.getByRole("button", { name: "新建账号" }).click();
    await admin
      .getByRole("table", { name: "账号" })
      .locator('tr[data-account="reader"]')
      .waitFor();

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

    // 模型服务 on the unified configuration: read only, no 应用配置.
    await settings(member, portal.origin, "models");
    const unified = member.getByRole("radio", {
        name: "使用统一配置（管理员提供）",
      }),
      mine = member.getByRole("radio", { name: "使用我自己的服务" });
    await unified.first().waitFor();
    expect(await unified.first().isChecked()).toBe(true);
    await member
      .locator(".ui-section-note", { hasText: "由管理员统一配置" })
      .first()
      .waitFor();
    expect(
      await member.getByRole("button", { name: "保存模型服务" }).count(),
    ).toBe(0);
    expect(await member.getByRole("button", { name: "应用配置" }).count()).toBe(
      0,
    );
    await shoot(member, "F11-member-models-unified");

    // Their own: the administrator's blocks, empty, remote only.
    await member
      .locator("label.ui-choice", { hasText: "使用我自己的服务" })
      .click();
    await member.getByRole("button", { name: "添加模型服务" }).click();
    await member.getByLabel("模型服务 1 名称").fill("mine");
    const address = member.getByLabel("模型服务 1 服务地址");
    await address.fill("http://127.0.0.1:9000/v1");
    await member.getByText("只能使用 https 的远程服务").first().waitFor();
    await address.fill("https://llm.example/v1");
    expect(await member.getByText("只能使用 https 的远程服务").count()).toBe(0);
    const provider = member.getByRole("group", { name: "模型服务 1" });
    await provider.getByRole("button", { name: "添加模型" }).click();
    await member.getByLabel("模型 1 远程名称").fill("m1");
    // No browser model among a member's bindings.
    expect(await member.getByText("浏览器模型", { exact: true }).count()).toBe(
      0,
    );
    await member.getByRole("button", { name: "保存模型服务" }).click();
    const services = member.locator(".ui-section", {
      has: member.getByRole("heading", { name: "模型服务", exact: true }),
    });
    await expect
      .poll(() => services.locator(".ui-block-footer-note").count())
      .toBe(0);
    // Its key goes to the member's own credentials (never shown again).
    await provider.getByRole("button", { name: "填写" }).click();
    await provider.getByLabel("mine 的密钥").fill("sk-not-a-real-key");
    await provider.getByRole("button", { name: "保存", exact: true }).click();
    await provider.getByText("已保存", { exact: true }).waitFor();
    await pick(member, /分析模型/u, "mine/m1");
    await member.getByRole("button", { name: "保存角色绑定" }).click();
    const roles = member.locator(".ui-section", {
      has: member.getByRole("heading", { name: "角色绑定", exact: true }),
    });
    await expect
      .poll(() => roles.locator(".ui-block-footer-note").count())
      .toBe(0);
    await member
      .locator(".settings-page")
      .evaluate((page) => page.scrollIntoView({ block: "start" }));
    await shoot(member, "F11-member-models-own");
    // 应用配置 restarts their library alone.
    await member.getByRole("button", { name: "应用配置" }).click();
    // The page waits for the restart quietly (its own status polling only).
    const applying = member.getByText(/将在任务结束后生效|正在重启/u);
    await applying.first().waitFor();
    await expect.poll(() => applying.count(), { timeout: 60_000 }).toBe(0);

    // Read again once the library is back: still their own, nothing left
    // to apply; the administrator's 模型服务 untouched.
    await expect
      .poll(
        async () => {
          await member.reload();
          try {
            await mine.first().waitFor({ timeout: 3000 });
          } catch {
            return false;
          }
          await member.waitForTimeout(1000);
          return (
            (await mine.first().isChecked()) &&
            (await member.getByRole("button", { name: "应用配置" }).count()) ===
              0 &&
            (await member.getByText(/正在重启|将在任务结束后生效/u).count()) ===
              0
          );
        },
        { timeout: 90_000, intervals: [1000] },
      )
      .toBe(true);
    await expect
      .poll(() => member.getByLabel("模型服务 1 名称").inputValue())
      .toBe("mine");
    await settings(admin, portal.origin, "models");
    await admin
      .getByRole("heading", { name: "模型服务", exact: true })
      .waitFor();
    await admin.getByText("尚无模型服务。").waitFor();
    expect(await admin.getByRole("radio").count()).toBe(0);

    // Back to the unified configuration: asked first, then read only.
    await member
      .locator("label.ui-choice", { hasText: "使用统一配置（管理员提供）" })
      .click();
    const ask = member.getByRole("dialog", { name: "切回统一配置？" });
    await ask.getByText("将删除你自己的这一类服务，含密钥。").waitFor();
    await ask.getByRole("button", { name: "切回统一配置" }).click();
    await ask.waitFor({ state: "detached" });
    await expect.poll(() => unified.first().isChecked()).toBe(true);
    await member.getByText("尚无模型服务。").waitFor();
    await member
      .locator(".ui-section-note", { hasText: "由管理员统一配置" })
      .first()
      .waitFor();
    expect(
      await member.getByRole("button", { name: "保存模型服务" }).count(),
    ).toBe(0);

    // 解析服务 the same way: remote only, saved to their own layer.
    await settings(member, portal.origin, "fulltext");
    await unified.first().waitFor();
    await member
      .locator("label.ui-choice", { hasText: "使用我自己的服务" })
      .click();
    const parser = member.getByRole("button", { name: /MinerU 连接模式/u });
    await parser.click();
    await member.getByRole("option").first().waitFor();
    expect(await member.getByRole("option").allTextContents()).toEqual([
      "远程 HTTPS",
    ]);
    await member.keyboard.press("Escape");
    await member
      .getByLabel("MinerU 服务地址")
      .fill("https://mineru.example/api");
    await member.getByLabel("MinerU 模型").fill("mineru-model");
    await member.getByRole("button", { name: "保存解析服务" }).click();
    const parsing = member.locator(".ui-section", {
      has: member.getByRole("heading", { name: "解析服务", exact: true }),
    });
    await expect
      .poll(() => parsing.locator(".ui-block-footer-note").count())
      .toBe(0);
    // The parameters stay the administrator's.
    await member
      .locator(".ui-section", {
        has: member.getByRole("heading", { name: "参数", exact: true }),
      })
      .locator(".ui-section-note", { hasText: "由管理员统一配置" })
      .waitFor();
    await member
      .locator(".settings-page")
      .evaluate((page) => page.scrollIntoView({ block: "start" }));
    await shoot(member, "F11-member-fulltext-own");
    await member.reload();
    await mine.first().waitFor();
    await expect.poll(() => mine.first().isChecked()).toBe(true);
    await expect
      .poll(() => member.getByLabel("MinerU 服务地址").inputValue())
      .toBe("https://mineru.example/api");
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);
