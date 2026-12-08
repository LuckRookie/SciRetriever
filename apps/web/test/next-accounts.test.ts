import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { startPortal } from "./portal-fixture.js";

/**
 * A service with accounts (page specs “登录”, “设置 → 账号”; technical 10,
 * 4.1–4.3 and 6): sign in by user name, a member made by the administrator
 * sets a new password first, reads the configuration without changing it,
 * and is signed out when disabled.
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

it("signs in by user name, lets the administrator make a member who sets a new password first, keeps a member's configuration read only, and signs a disabled member out (page specs “登录”, “设置 → 账号”)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const adminContext = await portal.browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const admin = await adminContext.newPage();
    admin.on("pageerror", (error) => errors.push(error.message));
    // The login page asks for a user name on a service with accounts.
    await admin.goto(portal.origin);
    await card(admin).getByText("用你的账号登录。").waitFor();
    expect(new URL(admin.url()).pathname).toBe("/auth");
    expect(await admin.getByLabel("密码或 API key").count()).toBe(0);
    await shoot(admin, "login-accounts");
    await signIn(admin, "admin", "not-the-password");
    await expect
      .poll(() => admin.getByRole("alert").textContent())
      .toBe("用户名或密码不正确。");
    await signIn(admin, "admin", WORKBENCH_TEST_PASSWORD);
    await admin.waitForURL((url) => url.pathname === "/");
    await admin.getByLabel("主导航").waitFor();

    // 设置 → 账号: first in the sections; my account, and the accounts.
    await settings(admin, portal.origin, "account");
    const nav = admin.getByRole("tablist", { name: "设置分区" });
    await nav.getByRole("tab", { name: "账号", selected: true }).waitFor();
    expect(
      await nav
        .getByRole("tab")
        .evaluateAll((tabs) => tabs.map((tab) => tab.textContent?.trim())),
    ).toEqual([
      "账号",
      "外观",
      "模型服务",
      "获取 PDF",
      "解析全文",
      "Agent 与扩展",
      "网络",
      "文献库文件",
      "运行状态",
      "高级",
    ]);
    const table = admin.getByRole("table", { name: "账号" });
    await table.locator('tr[data-account="admin"]').waitFor();
    // No 停用 on one's own row.
    expect(
      await admin.getByRole("button", { name: "停用：admin" }).count(),
    ).toBe(0);
    await admin.getByRole("button", { name: "新建账号" }).click();
    const form = admin.getByRole("group", { name: "新建账号" });
    await form.getByLabel("用户名").fill("reader");
    await form.getByLabel("显示名").fill("读者");
    await form.getByLabel("初始密码").fill("initial-pass-1");
    await form.getByLabel("再输一次").fill("initial-pass-1");
    await form.getByRole("button", { name: "新建账号" }).click();
    const row = table.locator('tr[data-account="reader"]');
    await row.waitFor();
    expect(await row.textContent()).toContain("读者");
    expect(await row.textContent()).toContain("成员");
    expect(await row.textContent()).toContain("启用");
    await admin
      .locator(".settings-page")
      .evaluate((page) => page.scrollIntoView({ block: "start" }));
    await shoot(admin, "settings-account-admin");

    // The member signs in with the initial password and sets a new one.
    const memberContext = await portal.browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const member = await memberContext.newPage();
    member.on("pageerror", (error) => errors.push(error.message));
    await member.goto(portal.origin);
    await signIn(member, "reader", "initial-pass-1");
    await card(member).getByRole("heading", { name: "设置新密码" }).waitFor();
    // Opened again, the login page goes on with the same step (the status
    // says a new password is due).
    await member.reload();
    await card(member).getByRole("heading", { name: "设置新密码" }).waitFor();
    await card(member)
      .getByText("至少 8 个字节，不能与用户名或当前密码相同")
      .waitFor();
    await shoot(member, "new-password");
    await member.getByLabel("当前密码").fill("initial-pass-1");
    await member.getByLabel("新密码", { exact: true }).fill("member-pass-22");
    await member.getByLabel("再输一次").fill("member-pass-2");
    await member.getByRole("button", { name: "保存并进入" }).click();
    await expect
      .poll(() => member.getByRole("alert").textContent())
      .toBe("两次输入的新密码不一致。");
    await member.getByLabel("再输一次").fill("member-pass-22");
    await member.getByRole("button", { name: "保存并进入" }).click();
    await member.waitForURL((url) => url.pathname === "/");
    await member.getByLabel("主导航").waitFor();
    // Any workbench request refused with 403 password-change-required goes
    // back to the login page's step (page specs “登录”).
    const refused = (url: URL) => url.pathname === "/api/workspace";
    await member.route(refused, (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ code: "password-change-required" }),
      }),
    );
    const toLogin = member.waitForRequest(
      (request) => new URL(request.url()).pathname === "/auth",
    );
    await member.reload();
    expect(
      new URL((await toLogin).url()).searchParams.get("next"),
    ).not.toBeNull();
    await member.unroute(refused);

    // A member's settings: my account only; the configuration read only.
    await settings(member, portal.origin, "account");
    await member.getByRole("heading", { name: "我的账号" }).waitFor();
    expect(
      await member.getByRole("heading", { name: "账号管理" }).count(),
    ).toBe(0);
    expect(await member.locator(".settings-content").textContent()).toContain(
      "成员",
    );
    await shoot(member, "settings-account-member");
    await settings(member, portal.origin, "models");
    // Part of the first block's description, right under its title.
    await member
      .locator(".ui-section")
      .first()
      .locator("header .ui-section-note", { hasText: "由管理员统一配置" })
      .waitFor();
    await member.getByRole("heading", { name: "模型服务" }).waitFor();
    // A member publishes no configuration: no 应用配置.
    expect(await member.getByRole("button", { name: "应用配置" }).count()).toBe(
      0,
    );
    expect(
      await member.locator("fieldset.settings-locked").getAttribute("disabled"),
    ).not.toBeNull();
    for (const name of [/^保存/u, /^测试/u, /^添加/u])
      expect(
        await member
          .locator(".settings-content")
          .getByRole("button", { name })
          .count(),
      ).toBe(0);
    await shoot(member, "member-models");
    // 共同视野 is the member's own; no Agent key yet.
    await settings(member, portal.origin, "agents");
    await member.getByRole("heading", { name: "共同视野" }).waitFor();
    await member
      .getByRole("switch", { name: "让 Agent 看到我正在看的内容" })
      .waitFor();
    await member.getByText("成员的 Agent 钥匙尚未开放").waitFor();
    await shoot(member, "member-agents");

    // Disabled by the administrator (asked first): signed out at once.
    await settings(admin, portal.origin, "account");
    await admin.getByRole("button", { name: "停用：reader" }).click();
    const ask = admin.getByRole("dialog");
    await ask.getByText("停用后此人立即退出登录，文献库原样保留。").waitFor();
    await ask.getByRole("button", { name: "停用", exact: true }).click();
    await table
      .locator('tr[data-account="reader"]', { hasText: "已停用" })
      .waitFor();
    await member.reload();
    await member.waitForURL((url) => url.pathname === "/auth");
    await signIn(member, "reader", "member-pass-22");
    await expect
      .poll(() => member.getByRole("alert").textContent())
      .toBe("用户名或密码不正确。");
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 180_000);
