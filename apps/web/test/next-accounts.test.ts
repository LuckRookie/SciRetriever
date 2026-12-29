import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { WritingManuscript } from "@sciretriever/contracts";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
} from "../../server/test/workbench-auth-fixture.js";
import {
  attachPortalClient,
  loginAndChangeInitialPassword,
} from "../../server/test/portal-client-fixture.js";
import { startPortal, type Portal } from "./portal-fixture.js";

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
/** The administrator signed in at 1440 px, page errors collected. */
async function signedInAdmin(portal: Portal, errors: string[]) {
  const context = await portal.browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const admin = await context.newPage();
  admin.on("pageerror", (error) => errors.push(error.message));
  await admin.goto(portal.origin);
  await signIn(admin, "admin", WORKBENCH_TEST_PASSWORD);
  await admin.waitForURL((url) => url.pathname === "/");
  await admin.getByLabel("主导航").waitFor();
  return admin;
}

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
      "Agent 与扩展",
      "成员",
      "文献来源与 PDF",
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
    ).toEqual(["账号", "外观与阅读", "模型", "全文处理", "Agent 与扩展"]);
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
    await member.getByRole("button", { name: "各项工作", exact: true }).click();
    await member.locator('[data-item="assign:analyze"]').waitFor();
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
    await member.getByRole("button", { name: "连接 Agent" }).click();
    await member.getByRole("button", { name: "改为手动新建钥匙" }).click();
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
    await admin.getByRole("button", { name: "连接 Agent" }).click();
    await admin.getByRole("button", { name: "改为手动新建钥匙" }).click();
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
    // While it opens, a row shows what is asked for only as far as it is open:
    // scrolled inside, 重置密码 would move away from under the pointer.
    const opening = await people
      .getByRole("button", { name: "reader", exact: true })
      .evaluate(async (row: HTMLElement) => {
        row.click();
        await new Promise(requestAnimationFrame);
        const clip = row
          .closest("[data-item]")!
          .querySelector(".ui-reveal-clip")!;
        const folded = clip.clientHeight < clip.scrollHeight;
        [...clip.querySelectorAll("button")].at(-1)!.scrollIntoView();
        return { folded, scrolled: clip.scrollTop };
      });
    expect(opening).toEqual({ folded: true, scrolled: 0 });
    const reset = admin.getByRole("group", { name: "成员：reader" });
    // What is still being read moves the buttons below it when it arrives.
    await reset.getByText("正在读取…").waitFor({ state: "detached" });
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
    await ask
      .getByText(
        "停用后此人立即退出登录，文献库原样保留；他拥有的稿件可以转交给别人。",
      )
      .waitFor();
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

it("shows each library's size, its last 12 months' use and disk use with 重新统计, and where new members' libraries go, with the reason a place is refused (page specs “设置 → 成员”; technical 10, 12)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const admin = await signedInAdmin(portal, errors);

    // The phase-5 routes, stubbed to the shapes of technical 10, 12.4: the
    // administrator's library is measured, “reader” not yet, “writer”'s
    // is being measured.
    const GB = 1024 ** 3;
    const stats: Record<string, Record<string, unknown>> = {
      reader: {
        literatures: null,
        literatures_at: null,
        disk_bytes: null,
        disk_at: null,
        measuring: false,
      },
      writer: {
        literatures: 40,
        literatures_at: "2026-12-09T08:00:00Z",
        disk_bytes: null,
        disk_at: null,
        measuring: true,
      },
    };
    let adminStats: Record<string, unknown> = {
      literatures: 12345,
      literatures_at: "2026-12-09T08:00:00Z",
      disk_bytes: Math.round(3.2 * GB),
      disk_at: "2026-12-09T06:30:00Z",
      measuring: false,
    };
    // A full row: a display name beside the user name, both kinds in use.
    let full: Record<string, unknown> = {};
    const member = (id: string, username: string, displayName: string) => ({
      id,
      username,
      display_name: displayName,
      role: "member",
      status: "active",
      created_at: "2026-11-01T00:00:00Z",
      last_login_at: "2026-12-08T10:00:00Z",
      library: { open: true, busy: false, failed: false },
      usage: null,
    });
    await admin.route(
      (url) => url.pathname === "/api/accounts",
      async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch();
        const body = (await response.json()) as {
          accounts: Record<string, unknown>[];
        };
        body.accounts = [
          ...body.accounts.map((entry) => ({
            ...entry,
            library_stats: adminStats,
            ...full,
          })),
          {
            ...member("acct-reader", "reader", "读者"),
            library_stats: stats.reader,
          },
          {
            ...member("acct-writer", "writer", "作者"),
            library_stats: stats.writer,
          },
        ];
        await route.fulfill({ response, json: body });
      },
    );
    // Newest first, 12 months; the administrator's use starts in 2026-08.
    const months = Array.from({ length: 12 }, (_, at) => {
      const date = new Date(Date.UTC(2026, 11 - at, 1));
      return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    });
    const used: Record<string, [number, number]> = {
      "2026-12": [15000, 31],
      "2026-11": [820, 0],
      "2026-09": [0, 12],
      "2026-08": [1200, 4],
    };
    await admin.route(
      (url) => /^\/api\/accounts\/[^/]+\/usage-history$/u.test(url.pathname),
      (route) => {
        const own = route.request().url().includes("/acct-") ? {} : used;
        return route.fulfill({
          json: {
            months: months.map((month) => ({
              month,
              agents: own[month]?.[0] ?? 0,
              parsing: own[month]?.[1] ?? 0,
            })),
          },
        });
      },
    );
    let measured = 0;
    await admin.route(
      (url) => /^\/api\/accounts\/[^/]+\/measure-disk$/u.test(url.pathname),
      (route) => {
        measured += 1;
        // Queued: the next read says 统计中, the one after the new figure.
        adminStats = { ...adminStats, measuring: true };
        setTimeout(() => {
          adminStats = {
            ...adminStats,
            measuring: false,
            disk_bytes: 4 * GB,
            disk_at: new Date().toISOString(),
          };
        }, 1_000);
        return route.fulfill({ json: { ok: true } });
      },
    );
    let root = {
      path: "/srv/sciretriever/accounts",
      total_bytes: 2000 * GB,
      free_bytes: Math.round(812.4 * GB),
      supported: true,
    };
    const refusals: Record<string, string> = {
      "relative/place": "accounts-data-root-not-absolute",
      "/proc/locked": "accounts-data-root-not-writable",
      "/mnt/nfs/libraries": "accounts-data-root-unsupported",
    };
    const posted: string[] = [];
    await admin.route(
      (url) => url.pathname === "/api/accounts/data-root",
      (route) => {
        if (route.request().method() === "GET")
          return route.fulfill({ json: root });
        const { path } = route.request().postDataJSON() as { path: string };
        posted.push(path);
        if (refusals[path])
          return route.fulfill({
            status: 400,
            json: { code: refusals[path] },
          });
        root = { ...root, path };
        return route.fulfill({ json: root });
      },
    );

    await settings(admin, portal.origin, "members");
    const people = admin.getByRole("group", { name: "成员", exact: true });
    const row = (name: string) =>
      people.locator(`[data-item="member:${name}"]`);
    const size = (name: string) =>
      row(name).locator(".ui-row-value [data-library]").first().textContent();
    // The size in each row: known, not yet measured, being measured.
    await expect.poll(() => size("admin")).toBe("12,345 篇 · 3.2 GB");
    expect(await size("reader")).toBe("—");
    expect(await size("writer")).toBe("40 篇 · 统计中");
    // The row stays one line.
    const height = await row("admin")
      .locator(".ui-row")
      .first()
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(height).toBeLessThan(60);
    await shoot(admin, "F28-members-1440");
    // With more to say than the line holds, the figures wrap; no word is
    // painted over another, down to a row 600 px wide.
    full = {
      display_name: "课题组文献库的管理员",
      usage: {
        month: "2026-12",
        categories: [
          { category: "agents", used: 123_450_000, limit: null },
          { category: "parsing", used: 12_345, limit: null },
        ].map((entry) => ({ ...entry, percent: 0, exhausted: false })),
        own: { agents: false, parsing: false },
      },
    };
    await admin.reload();
    for (const [viewport, width] of [
      [2048, 768],
      [1280, 708],
      [1172, 600],
      [600, 556],
    ] as const) {
      await admin.setViewportSize({ width: viewport, height: 900 });
      await row("admin").getByText("已用").first().waitFor();
      const laid = await row("admin")
        .locator(".ui-row")
        .first()
        .evaluate((element) => {
          const words = document.createTreeWalker(
              element,
              NodeFilter.SHOW_TEXT,
            ),
            boxes: { text: string; box: DOMRect }[] = [];
          while (words.nextNode()) {
            const range = document.createRange();
            range.selectNodeContents(words.currentNode);
            for (const box of range.getClientRects())
              boxes.push({ text: words.currentNode.textContent ?? "", box });
          }
          const own = element.getBoundingClientRect();
          return {
            width: Math.round(own.width),
            over: boxes.flatMap((a, at) => [
              ...boxes
                .slice(at + 1)
                .filter(
                  (b) =>
                    a.box.left < b.box.right - 1 &&
                    b.box.left < a.box.right - 1 &&
                    a.box.top < b.box.bottom - 4 &&
                    b.box.top < a.box.bottom - 4,
                )
                .map((b) => `${a.text} × ${b.text}`),
              ...(a.box.left < own.left || a.box.right > own.right
                ? [`${a.text} outside`]
                : []),
            ]),
          };
        });
      expect(laid).toEqual({ width, over: [] });
      await shoot(admin, `3-members-${viewport}`);
    }
    full = {};
    await admin.setViewportSize({ width: 1440, height: 900 });
    await admin.reload();

    // Opened: 近 12 个月用量 from the earliest month with use, newest first.
    await people.getByRole("button", { name: "admin", exact: true }).click();
    const editor = admin.getByRole("group", { name: "成员：admin" });
    const history = editor.getByRole("table", { name: "近 12 个月用量" });
    await history.waitFor();
    expect(
      await history
        .locator("tbody tr")
        .evaluateAll((rows) => rows.map((tr) => tr.getAttribute("data-month"))),
    ).toEqual(["2026-12", "2026-11", "2026-10", "2026-09", "2026-08"]);
    expect(
      await history.locator('tr[data-month="2026-12"]').textContent(),
    ).toBe("2026年12月1.5 万31 页");
    expect(
      await history.locator('tr[data-month="2026-10"]').textContent(),
    ).toBe("2026年10月00 页");
    // 磁盘占用 and 重新统计: 统计中 until a later read shows the new figure.
    expect(await editor.locator("[data-disk]").textContent()).toBe("3.2 GB");
    await shoot(admin, "F28-member-open-1440");
    await editor.getByRole("button", { name: "重新统计" }).click();
    await expect
      .poll(() => editor.locator("[data-disk]").textContent())
      .toBe("统计中");
    expect(await size("admin")).toBe("12,345 篇 · 统计中");
    expect(measured).toBe(1);
    await expect
      .poll(() => editor.locator("[data-disk]").textContent(), {
        timeout: 20_000,
      })
      .toBe("4.0 GB");
    expect(await size("admin")).toBe("12,345 篇 · 4.0 GB");
    // A member without use: a short line, no months.
    await people.getByRole("button", { name: "reader", exact: true }).click();
    const readerEditor = admin.getByRole("group", { name: "成员：reader" });
    await readerEditor.getByText("还没有用量").waitFor();
    expect(await readerEditor.locator("[data-disk]").textContent()).toBe("—");
    await people.getByRole("button", { name: "reader", exact: true }).click();

    // 新成员的库位置: the path with 复制, the room on its disk; opened, a
    // refused place says why under the field.
    const place = admin.locator('[data-item="data-root"]');
    await place.waitFor();
    expect(await place.locator(".settings-path code").textContent()).toBe(
      "/srv/sciretriever/accounts",
    );
    expect(await place.locator("[data-room]").textContent()).toBe(
      "剩余 812.4 GB / 共 2,000.0 GB",
    );
    await place.getByRole("button", { name: "复制新成员的库位置" }).waitFor();
    await place
      .getByRole("button", { name: "新成员的库位置", exact: true })
      .click();
    const form = admin.getByRole("group", { name: "新成员的库位置" });
    await form.getByText("只影响以后新建的成员，已有的库不搬").waitFor();
    const field = form.getByLabel("新成员的库位置");
    for (const [path, reason] of [
      ["relative/place", "不是绝对路径。"],
      ["/proc/locked", "这个位置不可写。"],
      ["/mnt/nfs/libraries", "不是本机磁盘。"],
    ] as const) {
      await field.fill(path);
      await form.getByRole("button", { name: "保存" }).click();
      await form.getByText(reason, { exact: true }).waitFor();
      expect(await field.getAttribute("aria-invalid")).toBe("true");
      if (path === "/mnt/nfs/libraries") {
        await place.scrollIntoViewIfNeeded();
        await shoot(admin, "F28-data-root-refused-1440");
      }
    }
    await field.fill("/data/libraries");
    await form.getByRole("button", { name: "保存" }).click();
    await form.getByText("已保存。").waitFor();
    await expect
      .poll(() => place.locator(".settings-path code").textContent())
      .toBe("/data/libraries");
    expect(posted).toEqual([
      "relative/place",
      "/proc/locked",
      "/mnt/nfs/libraries",
      "/data/libraries",
    ]);

    // The same at 2000 px: one line a member, the editor open.
    await admin.setViewportSize({ width: 2000, height: 1100 });
    await people.getByRole("button", { name: "admin", exact: true }).click();
    await history.waitFor();
    await people.scrollIntoViewIfNeeded();
    await shoot(admin, "F28-member-open-2000");
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);

it("changes one's own display name, renames a member and says when the user name is taken, changes a role after asking, and deletes a disabled account, saying where its files stay (page specs “设置 → 账号”, “设置 → 成员”; technical 10, 6)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const admin = await signedInAdmin(portal, errors);
    // 我的账号: the display name opens in place; saved, the row closes on
    // the new name with “已保存” beside it. An administrator's user name
    // opens the same way.
    await settings(admin, portal.origin, "account");
    const mine = admin.getByRole("group", { name: "修改显示名" });
    await admin.getByRole("button", { name: "显示名", exact: true }).click();
    await mine.getByLabel("显示名").fill("管理者");
    await mine.getByRole("button", { name: "保存", exact: true }).click();
    await admin.getByText("已保存", { exact: true }).waitFor();
    await mine.waitFor({ state: "hidden" });
    await admin.getByText("管理者", { exact: true }).waitFor();
    await admin.getByRole("button", { name: "用户名", exact: true }).waitFor();
    const records = admin.getByRole("group", { name: "维护记录" });
    await records
      .locator('[data-item="audit"]', { hasText: "你修改了显示名" })
      .waitFor();

    // Two members, made in “＋ 新建成员”.
    await settings(admin, portal.origin, "members");
    const people = admin.getByRole("group", { name: "成员", exact: true });
    for (const username of ["reader", "writer"]) {
      await people.getByRole("button", { name: "新建成员" }).click();
      const form = admin.getByRole("group", { name: "新建成员" });
      await form.getByLabel("用户名").fill(username);
      await form.getByLabel("初始密码").fill("initial-pass-1");
      await form.getByLabel("再输一次").fill("initial-pass-1");
      await form.getByRole("button", { name: "新建", exact: true }).click();
      await people.locator(`[data-item="member:${username}"]`).waitFor();
    }
    // Renamed with the editor's 保存: a name taken is said under the user
    // name; only the profile route is called, the limits left alone.
    const sent: string[] = [];
    admin.on("request", (request) => {
      if (request.method() === "POST")
        sent.push(new URL(request.url()).pathname);
    });
    await people.getByRole("button", { name: "reader", exact: true }).click();
    let editor = admin.getByRole("group", { name: "成员：reader" });
    const username = editor.getByLabel("用户名");
    await username.fill("writer");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    await editor.getByText("用户名已被使用。", { exact: true }).waitFor();
    expect(await username.getAttribute("aria-invalid")).toBe("true");
    await username.fill("reader2");
    await editor.getByLabel("显示名").fill("读者二");
    await editor.getByRole("button", { name: "保存", exact: true }).click();
    const row = people.locator('[data-item="member:reader2"]');
    await row.waitFor();
    expect(await row.locator(".ui-row-name").first().textContent()).toBe(
      "读者二reader2",
    );
    expect(sent.filter((path) => /\/(profile|quota)$/u.test(path))).toEqual([
      expect.stringMatching(/\/profile$/u),
      expect.stringMatching(/\/profile$/u),
    ]);
    editor = admin.getByRole("group", { name: "成员：reader2" });

    // 身份: asked first. The library reopened under the new role is said
    // in the line; a refusal puts the role back and says why.
    const role = (name: string) => editor.getByRole("radio", { name });
    const roleRoute = (url: URL) => url.pathname.endsWith("/role");
    await admin.route(roleRoute, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({
        response,
        json: { ...body, library_restarted: true },
      });
    });
    await role("管理员").click({ force: true });
    const ask = admin.getByRole("dialog");
    await ask
      .getByRole("heading", { name: "把 读者二 设为管理员？" })
      .waitFor();
    await ask.getByText("此后他能管理成员、服务与系统设置。").waitFor();
    await ask.getByRole("button", { name: "设为管理员" }).click();
    await editor
      .getByText("已切换。他的文献库已重新打开，进行中的任务会自动接着做。")
      .waitFor();
    await expect.poll(() => role("管理员").isChecked()).toBe(true);
    await shoot(admin, "accounts-role-changed");
    await admin.unroute(roleRoute);
    await admin.route(roleRoute, (route) =>
      route.fulfill({ status: 409, json: { code: "last-admin-required" } }),
    );
    await role("成员").click({ force: true });
    await ask.getByRole("heading", { name: "把 读者二 改为成员？" }).waitFor();
    await ask.getByText("此后他只能管理自己的账号与文献库。").waitFor();
    await ask.getByRole("button", { name: "改为成员" }).click();
    await editor.getByText("至少要保留一位启用的管理员。").waitFor();
    expect(await role("管理员").isChecked()).toBe(true);
    await admin.unroute(roleRoute);

    // One's own row: 成员 is not offered, and there is no 删除账号.
    await people.getByRole("button", { name: "admin", exact: true }).click();
    const own = admin.getByRole("group", { name: "成员：admin" });
    expect(await own.getByRole("radio", { name: "成员" }).isDisabled()).toBe(
      true,
    );
    await own.getByText("不能降低自己的身份").waitFor();
    expect(await own.getByRole("button", { name: "删除账号" }).count()).toBe(0);

    // 删除账号 waits for 停用; then the dialog waits for the user name.
    await people.getByRole("button", { name: "reader2", exact: true }).click();
    const remove = editor.getByRole("button", { name: "删除账号" });
    expect(await remove.isDisabled()).toBe(true);
    await editor.getByText("停用后才能删除").waitFor();
    await editor.getByRole("button", { name: "停用", exact: true }).click();
    await ask.getByRole("button", { name: "停用", exact: true }).click();
    await expect.poll(() => remove.isDisabled()).toBe(false);
    await remove.click();
    await ask
      .getByRole("heading", { name: "删除 读者二（reader2）？" })
      .waitFor();
    const confirm = ask.getByRole("button", { name: "删除", exact: true });
    expect(await confirm.isDisabled()).toBe(true);
    await ask.getByLabel("输入用户名以确认").fill("reader");
    expect(await confirm.isDisabled()).toBe(true);
    await ask.getByLabel("输入用户名以确认").fill("reader2");
    expect(await confirm.isDisabled()).toBe(false);
    await shoot(admin, "accounts-delete-dialog");
    await confirm.click();
    await row.waitFor({ state: "detached" });
    const notice = admin.locator(".settings-notice");
    await notice.waitFor();
    expect(await notice.textContent()).toMatch(
      new RegExp(
        `^已删除 reader2。文献库文件仍在 ${portal.dataRoot}/[0-9a-f-]{36}`,
        "u",
      ),
    );
    await notice.getByRole("button", { name: "复制路径" }).waitFor();
    await notice.getByRole("button", { name: "关闭这条提示" }).click();
    await notice.waitFor({ state: "detached" });
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);

it("hands the manuscripts of a disabled account over to others, one at a time, and says before the account is deleted how many are left (page specs “设置 → 成员”; technical 11, 3.3)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const { origin } = portal;
    const owner = await attachPortalClient(origin, await portalLogin(origin));
    const member = async (username: string, displayName: string) => {
      const made = await owner.call("/api/accounts", {
        username,
        display_name: displayName,
        role: "member",
        initial_password: "initial-pass-1",
      });
      expect(made.status).toBe(201);
      const { account } = (await made.json()) as { account: { id: string } };
      return account.id;
    };
    await member("zhao", "赵一鸣");
    const zhou = await member("zhou", "周琳");
    const chen = await member("chen", "陈伟");
    const cookie = await loginAndChangeInitialPassword(
      origin,
      "zhao",
      "initial-pass-1",
      "member-pass-22",
    );
    const write = (method: string, path: string, body: unknown) =>
      fetch(`${origin}/api/writing/${path}`, {
        method,
        headers: { Cookie: cookie, Origin: origin },
        body: JSON.stringify(body),
      });
    const TITLES = [
      "激发态分子内质子转移的溶剂效应",
      "Edge states and energy gaps in graphene nanoribbons: a revised account with many-body corrections",
      "基金申请书 2027",
    ];
    for (const [title, people] of [
      [TITLES[0]!, [chen]],
      [TITLES[1]!, [zhou, chen]],
      [TITLES[2]!, []],
    ] as const) {
      const made = await write("POST", "manuscripts", { title });
      const { manuscript_id: id } = (await made.json()) as WritingManuscript;
      for (const one of people)
        expect(
          (
            await write("PUT", `manuscripts/${id}/members/${one}`, {
              role: "editor",
            })
          ).status,
        ).toBe(200);
    }

    const admin = await signedInAdmin(portal, errors);
    await admin.setViewportSize({ width: 1600, height: 1000 });
    const asked: string[] = [];
    admin.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/writing/accounts/")) asked.push(pathname);
    });
    await settings(admin, origin, "members");
    const people = admin.getByRole("group", { name: "成员", exact: true });
    const show = () =>
      people.getByRole("button", { name: "zhao", exact: true }).click();
    await show();
    const editor = admin.getByRole("group", { name: "成员：zhao" });
    const act = (name: string) =>
      editor.getByRole("button", { name, exact: true });
    // In use: nothing of his manuscripts is shown, or asked.
    await editor.getByText("磁盘占用").waitFor();
    expect(await editor.getByText("稿件", { exact: true }).count()).toBe(0);
    await act("停用").click();
    await admin
      .getByRole("dialog")
      .getByRole("button", { name: "停用", exact: true })
      .click();
    await editor.getByText("拥有 3 份").waitFor();
    expect(asked).toHaveLength(1);
    await people
      .locator('[data-item="member:zhao"]')
      .evaluate((row) => row.scrollIntoView({ block: "start" }));
    await shoot(admin, "handover-row");

    await act("转交…").click();
    const dialog = admin.getByRole("dialog", { name: "转交 赵一鸣 的稿件" });
    const line = (title: string) =>
      dialog.getByRole("listitem").filter({ hasText: title });
    await line(TITLES[2]!).getByText("只有他自己").waitFor();
    expect(await line(TITLES[1]!).textContent()).toContain("周琳、陈伟 · ");
    await line(TITLES[0]!).getByRole("button", { name: "转交给…" }).waitFor();
    await shoot(admin, "handover-dialog");
    // Those who write in it first, then the others in use; never himself.
    const choose = async (title: string, name: string) => {
      await line(title).getByRole("button", { name: "转交给…" }).click();
      await admin.getByRole("menuitem", { name }).click();
    };
    await line(TITLES[0]!).getByRole("button", { name: "转交给…" }).click();
    const names = await admin.getByRole("menuitem").allTextContents();
    expect(names[0]).toBe("陈伟");
    expect(names.slice(1).sort()).toEqual(["管理员（你）", "周琳"].sort());
    expect(
      await admin.locator(".ui-menu-item[data-divider]").textContent(),
    ).toBe(names[1]);
    await shoot(admin, "handover-menu");
    await admin.keyboard.press("Escape");

    await choose(TITLES[1]!, "周琳");
    const confirm = admin.getByRole("dialog", {
      name: `把「${TITLES[1]}」转交给 周琳？`,
    });
    await confirm
      .getByText("此后由他管理这份稿件，可以修改、分享和删除。")
      .waitFor();
    await shoot(admin, "handover-confirm");
    // Refused: the reason is said, and nothing has gone.
    const refuse = (url: URL) => url.pathname.includes("/owner/");
    await admin.route(refuse, (route) =>
      route.fulfill({
        status: 404,
        json: { code: "writing-person-not-found" },
      }),
    );
    const hand = confirm.getByRole("button", { name: "转交", exact: true });
    await hand.click();
    await confirm.getByText("对方的账号已停用或已删除，没有转交。").waitFor();
    await admin.unroute(refuse);
    await hand.click();
    await confirm.waitFor({ state: "detached" });
    await line(TITLES[1]!).waitFor({ state: "detached" });
    expect(await dialog.getByRole("listitem").count()).toBe(2);
    await dialog.getByRole("button", { name: "完成" }).click();
    await editor.getByText("拥有 2 份").waitFor();

    // Deleting says what would be left behind.
    const LEFT = "他拥有的 2 份稿件还没有转交，删除账号后不能再转交。";
    await act("删除账号").click();
    const removing = admin.getByRole("dialog", { name: /^删除 赵一鸣/u });
    await removing.getByText(LEFT).waitFor();
    await shoot(admin, "handover-delete");
    await removing.getByRole("button", { name: "取消" }).click();

    // Not read: why, and the rest of the row works.
    const unread = (url: URL) => url.pathname.endsWith("/manuscripts");
    await admin.route(unread, (route) =>
      route.fulfill({ status: 404, json: { code: "account-not-found" } }),
    );
    await admin.reload();
    await show();
    await editor.getByText("这个账号已删除，不能再转交他的稿件。").waitFor();
    expect(await act("删除账号").isDisabled()).toBe(false);
    await admin.unroute(unread);
    await admin.reload();
    await show();

    await act("转交…").click();
    for (const [title, name] of [
      [TITLES[0]!, "陈伟"],
      [TITLES[2]!, "管理员（你）"],
    ] as const) {
      await choose(title, name);
      await admin
        .getByRole("dialog", { name: /^把「/u })
        .getByRole("button", { name: "转交", exact: true })
        .click();
      await line(title).waitFor({ state: "detached" });
    }
    await dialog.getByText("都已转交", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "完成" }).click();
    await editor.getByText("没有他拥有的稿件").waitFor();
    await act("删除账号").click();
    await removing.getByLabel("输入用户名以确认").waitFor();
    expect(await removing.getByText("还没有转交").count()).toBe(0);
    await removing.getByRole("button", { name: "取消" }).click();
    // What was handed to oneself is in one's own list, to be opened.
    await admin.goto(`${origin}/?view=write`);
    await admin.getByText(TITLES[2]!).first().waitFor();
    expect(await admin.getByText(TITLES[0]!).count()).toBe(0);

    // Back in use, he finds it in 维护记录.
    await settings(admin, origin, "members");
    await show();
    await act("启用").click();
    await act("停用").waitFor();
    const context = await portal.browser.newContext();
    const his = await context.newPage();
    await his.goto(origin);
    await signIn(his, "zhao", "member-pass-22");
    await his.waitForURL((url) => url.pathname === "/");
    await settings(his, origin, "account");
    await his
      .getByRole("group", { name: "维护记录" })
      .getByText("管理员把你的一份稿件转交给了 周琳", { exact: true })
      .waitFor();
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);
