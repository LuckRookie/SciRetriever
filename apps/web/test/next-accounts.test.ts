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

it("signs in by user name, lets the administrator make a member who sets a new password first, shows a member the model page without the administrator's settings, and signs a disabled member out (page specs “登录”, “设置 → 账号”)", async () => {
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

    // 设置: 账号 first; the people are under 管理 → 成员.
    await settings(admin, portal.origin, "account");
    const nav = admin.getByRole("navigation", { name: "设置分区" });
    await nav
      .getByRole("link", { name: "账号", exact: true })
      .and(admin.locator('[aria-current="page"]'))
      .waitFor();
    expect(
      await nav
        .getByRole("link")
        .evaluateAll((links) => links.map((link) => link.textContent?.trim())),
    ).toEqual([
      "账号",
      "外观与阅读",
      "模型",
      "全文处理",
      "Agent 接入",
      "成员",
      "获取 PDF",
      "网络",
      "系统",
    ]);
    await settings(admin, portal.origin, "members");
    const people = admin.getByRole("group", { name: "成员", exact: true });
    await people.locator('[data-item="member:admin"]').waitFor();
    // No 停用 on one's own row.
    await people.getByRole("button", { name: "admin", exact: true }).click();
    await admin.getByRole("group", { name: "成员：admin" }).waitFor();
    expect(
      await admin
        .getByRole("group", { name: "成员：admin" })
        .getByRole("button", { name: "停用" })
        .count(),
    ).toBe(0);
    // “＋ 新建成员” is the list's last row; it opens in place.
    await people.getByRole("button", { name: "新建成员", exact: true }).click();
    const form = admin.getByRole("group", { name: "新建成员" });
    await form.getByLabel("用户名").fill("reader");
    await form.getByLabel("显示名").fill("读者");
    await form.getByLabel("初始密码").fill("initial-pass-1");
    await form.getByLabel("再输一次").fill("initial-pass-1");
    await form.getByRole("button", { name: "新建", exact: true }).click();
    const row = people.locator('[data-item="member:reader"]');
    await row.waitFor();
    expect(await row.textContent()).toContain("读者");
    expect(await row.textContent()).toContain("reader");
    await form.waitFor({ state: "detached" });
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

    // A member's settings: my account; no 管理 group, no 成员.
    await settings(member, portal.origin, "account");
    await member.getByRole("heading", { name: "我的账号" }).waitFor();
    expect(
      await member
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link")
        .allTextContents(),
    ).toEqual(["账号", "外观与阅读", "模型", "全文处理", "Agent 接入"]);
    expect(await member.getByRole("heading", { name: "成员" }).count()).toBe(0);
    expect(await member.locator(".settings-content").textContent()).toContain(
      "成员",
    );
    await shoot(member, "settings-account-member");
    await settings(member, portal.origin, "models");
    // A member's model page (page specs “设置 → 模型”): each work and the
    // model it uses, in words — nothing provided yet, so 未设置 — and their
    // own services beside it; no browser row, nothing to save or apply.
    await member.getByRole("heading", { name: "模型分配" }).waitFor();
    await member.getByRole("heading", { name: "模型服务" }).waitFor();
    expect(
      await member.locator('[data-item="assign:default"]').textContent(),
    ).toContain("未设置");
    expect(
      await member
        .getByRole("button", { name: "浏览器获取 PDF", exact: true })
        .count(),
    ).toBe(0);
    expect(await member.getByRole("button", { name: "应用配置" }).count()).toBe(
      0,
    );
    expect(await member.locator("fieldset.settings-locked").count()).toBe(0);
    await member
      .getByRole("button", { name: "添加我的模型服务", exact: true })
      .waitFor();
    for (const name of [/^保存/u, /^测试/u])
      expect(
        await member
          .locator(".settings-content")
          .getByRole("button", { name })
          .count(),
      ).toBe(0);
    await shoot(member, "member-models");
    // 共同视野 is the member's own; under it, the member's Agent 钥匙
    // (technical 10, 9).
    await settings(member, portal.origin, "agents");
    await member.getByRole("heading", { name: "共同视野" }).waitFor();
    await member
      .getByRole("switch", { name: "让 Agent 看到当前页面" })
      .waitFor();
    await member.getByRole("heading", { name: "Agent 钥匙" }).waitFor();
    expect(await member.getByText("成员的 Agent 钥匙尚未开放").count()).toBe(0);
    await member.getByRole("button", { name: "新建钥匙" }).click();
    const newKey = member.getByRole("group", { name: "新建钥匙" });
    await newKey.getByLabel("名字").fill("我的 Claude");
    await newKey.getByRole("button", { name: "新建", exact: true }).click();
    // Shown this once: the paragraph to hand over, with the key in it.
    const handover = member.getByRole("group", { name: "交给 Agent 的内容" });
    const said = await handover
      .locator(".settings-key-handover-text")
      .textContent();
    const key = /钥匙：(sra_[\w-]{43})$/u.exec(said ?? "")?.[1] ?? "";
    expect(key).not.toBe("");
    expect(said).toContain(`文献库地址：${portal.origin}`);
    expect(said).toContain(`${portal.origin}/agent/install.md`);
    expect(said).toContain("按安装说明里“使用者给了你一把钥匙”的情况接入");
    await shoot(member, "F10-handover");
    // The member's Agent gets in with it.
    const intake = () =>
      fetch(`${portal.origin}/api/v1/intake/instructions`, {
        headers: { Authorization: `Bearer ${key}` },
      });
    expect((await intake()).status).toBe(200);
    // Closed, the key is not shown again: only its row is left.
    await handover.getByRole("button", { name: "我已交给 Agent" }).click();
    await handover.waitFor({ state: "detached" });
    const keyRow = member
      .getByRole("group", { name: "Agent 钥匙" })
      .locator('[data-item="key:我的 Claude"]');
    await keyRow.waitFor();
    expect(
      await member.locator(".settings-content").textContent(),
    ).not.toContain(key);
    await shoot(member, "F10-member-agents");
    // Revoked in its opened row (asked first): the Agent is refused from
    // then on.
    await keyRow
      .getByRole("button", { name: "我的 Claude", exact: true })
      .click();
    await member.getByRole("button", { name: "吊销：我的 Claude" }).click();
    const askRevoke = member.getByRole("dialog");
    await askRevoke.getByText("吊销后用这把钥匙的 Agent 立即断开。").waitFor();
    await askRevoke.getByRole("button", { name: "吊销", exact: true }).click();
    await keyRow.waitFor({ state: "detached" });
    expect((await intake()).status).toBe(401);

    // The administrator's keys: the key file's row, which is not revoked
    // here, beside a key of their own.
    await settings(admin, portal.origin, "agents");
    const adminKeys = admin.getByRole("group", { name: "Agent 钥匙" });
    const fileRow = adminKeys.locator('[data-item="key:原 web 钥匙"]');
    await fileRow.waitFor();
    expect(await fileRow.textContent()).toContain("原 Web 密钥");
    expect(await fileRow.textContent()).toContain("在服务器的密钥文件中");
    expect(await fileRow.getByRole("button").count()).toBe(0);
    await admin.getByRole("button", { name: "新建钥匙" }).click();
    const adminNew = admin.getByRole("group", { name: "新建钥匙" });
    await adminNew.getByLabel("名字").fill("实验室的 Codex");
    await adminNew.getByRole("button", { name: "新建", exact: true }).click();
    await admin
      .getByRole("group", { name: "交给 Agent 的内容" })
      .getByRole("button", { name: "我已交给 Agent" })
      .click();
    await adminKeys.locator('[data-item="key:实验室的 Codex"]').waitFor();
    await shoot(admin, "F10-admin-keys");

    // The administrator resets the member's password: the member, signed
    // out, sets their own again and finds it in 维护记录.
    await settings(admin, portal.origin, "members");
    await people.getByRole("button", { name: "reader", exact: true }).click();
    const reset = admin.getByRole("group", { name: "成员：reader" });
    await reset.getByRole("button", { name: "重置密码", exact: true }).click();
    await reset.getByLabel("新密码", { exact: true }).fill("reset-pass-33");
    await reset.getByLabel("再输一次").fill("reset-pass-33");
    await reset.getByRole("button", { name: "重置密码", exact: true }).click();
    await reset.getByText("密码已重置", { exact: false }).waitFor();
    await shoot(admin, "F10-accounts-table");
    await member.goto(portal.origin);
    await member.waitForURL((url) => url.pathname === "/auth");
    await signIn(member, "reader", "reset-pass-33");
    await card(member).getByRole("heading", { name: "设置新密码" }).waitFor();
    await member.getByLabel("当前密码").fill("reset-pass-33");
    await member.getByLabel("新密码", { exact: true }).fill("member-pass-44");
    await member.getByLabel("再输一次").fill("member-pass-44");
    await member.getByRole("button", { name: "保存并进入" }).click();
    await member.waitForURL((url) => url.pathname === "/");
    await settings(member, portal.origin, "account");
    const records = member.getByRole("group", { name: "维护记录" });
    await records
      .locator('[data-item="audit"]', { hasText: "管理员重置了密码" })
      .first()
      .waitFor();
    // Every record about the member, newest first, in the page's words.
    expect(
      await records
        .locator('[data-item="audit"] .ui-row-name')
        .allTextContents(),
    ).toEqual([
      "你修改了密码",
      "管理员重置了密码",
      "你修改了密码",
      "管理员创建了账号",
    ]);
    await records.scrollIntoViewIfNeeded();
    await shoot(member, "F10-maintenance-records");

    // Disabled by the administrator (asked first): signed out at once.
    await settings(admin, portal.origin, "members");
    await people.getByRole("button", { name: "reader", exact: true }).click();
    await admin
      .getByRole("group", { name: "成员：reader" })
      .getByRole("button", { name: "停用", exact: true })
      .click();
    const ask = admin.getByRole("dialog");
    await ask.getByText("停用后此人立即退出登录，文献库原样保留。").waitFor();
    await ask.getByRole("button", { name: "停用", exact: true }).click();
    await people
      .locator('[data-item="member:reader"]', { hasText: "已停用" })
      .waitFor();
    await member.reload();
    await member.waitForURL((url) => url.pathname === "/auth");
    await signIn(member, "reader", "member-pass-44");
    await expect
      .poll(() => member.getByRole("alert").textContent())
      .toBe("用户名或密码不正确。");
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);
