import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { startPortal } from "./portal-fixture.js";

/**
 * A member's library that does not open because of their own services
 * (page specs “登录”, “设置 → 账号”; technical 10, 10.3): the sign-in page
 * says why and offers 恢复为统一配置; the administrator can do the same from
 * their row under 设置 → 成员.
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
/** Own Agents services without their key: the library will not start. */
const BROKEN = [
  "[providers.mine]",
  'api = "openai-chat-completions"',
  'base_url = "https://llm.example/v1"',
  "",
  '[models."mine/m1"]',
  "stream = false",
  "",
  "[analyze]",
  'model = "mine/m1"',
  "",
].join("\n");

it("sends a member whose own services keep their library shut to the sign-in page, which says why and restores the unified configuration; the administrator can too (page specs “登录”, “设置 → 账号”)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const browserFor = async () => {
      const context = await portal.browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      return page;
    };
    const admin = await browserFor();
    await admin.goto(portal.origin);
    await signIn(admin, "admin", WORKBENCH_TEST_PASSWORD);
    await admin.waitForURL((url) => url.pathname === "/");
    await admin.goto(`${portal.origin}/?view=set&setting=members`);
    const people = admin.getByRole("group", { name: "成员", exact: true });
    // Two members, each library broken before it is first opened.
    const libraries: Record<string, string> = {};
    for (const username of ["reader", "other"]) {
      const before = new Set(await readdir(portal.dataRoot));
      await people
        .getByRole("button", { name: "新建成员", exact: true })
        .click();
      const form = admin.getByRole("group", { name: "新建成员" });
      await form.getByLabel("用户名").fill(username);
      await form.getByLabel("初始密码").fill("initial-pass-1");
      await form.getByLabel("再输一次").fill("initial-pass-1");
      await form.getByRole("button", { name: "新建", exact: true }).click();
      await people.locator(`[data-item="member:${username}"]`).waitFor();
      await form.waitFor({ state: "detached" });
      const added = (await readdir(portal.dataRoot)).filter(
        (name) => !before.has(name),
      );
      expect(added).toHaveLength(1);
      libraries[username] = added[0]!;
      await writeFile(
        join(portal.dataRoot, added[0]!, ".sciretriever", "config.toml"),
        BROKEN,
        { mode: 0o600 },
      );
    }
    const firstVisit = async (username: string) => {
      const page = await browserFor();
      await page.goto(portal.origin);
      await signIn(page, username, "initial-pass-1");
      await card(page).getByRole("heading", { name: "设置新密码" }).waitFor();
      await page.getByLabel("当前密码").fill("initial-pass-1");
      await page.getByLabel("新密码", { exact: true }).fill("member-pass-22");
      await page.getByLabel("再输一次").fill("member-pass-22");
      await page.getByRole("button", { name: "保存并进入" }).click();
      return page;
    };

    // The member: on to the sign-in page's “文献库暂时打不开”, with why.
    const member = await firstVisit("reader");
    await card(member)
      .getByRole("heading", { name: "文献库暂时打不开" })
      .waitFor();
    expect(new URL(member.url()).searchParams.get("library")).not.toBeNull();
    const reason = await member.locator(".auth-library-reason").textContent();
    expect(reason).toBeTruthy();
    expect(reason).not.toContain("文献库未能打开");
    await member.getByRole("button", { name: "退出登录" }).waitFor();
    await shoot(member, "F12a-library-card");
    // 恢复为统一配置, asked first, then into the workbench.
    await card(member).getByRole("button", { name: "恢复为统一配置" }).click();
    const ask = member.getByRole("group", { name: "恢复为统一配置" });
    await ask.getByText("将删除你自己的模型服务与解析服务，含密钥。").waitFor();
    await shoot(member, "F12a-library-confirm");
    await ask.getByRole("button", { name: "恢复为统一配置" }).click();
    await member.waitForURL((url) => url.pathname === "/");
    await member.getByLabel("主导航").waitFor();

    // The other member's library: the administrator restores it.
    const other = await firstVisit("other");
    await card(other)
      .getByRole("heading", { name: "文献库暂时打不开" })
      .waitFor();
    await admin.reload();
    const row = people.locator('[data-item="member:other"]');
    const problem = row.locator(".settings-member-problem").first();
    await problem.waitFor();
    // Hovered, it says why.
    expect(await problem.getAttribute("title")).toBeTruthy();
    // The member who restored their own is open again: no such action.
    await people.getByRole("button", { name: "reader", exact: true }).click();
    const readerEditor = admin.getByRole("group", { name: "成员：reader" });
    await readerEditor.getByRole("button", { name: "重置密码" }).waitFor();
    expect(
      await readerEditor
        .getByRole("button", { name: "恢复为统一配置" })
        .count(),
    ).toBe(0);
    await people.getByRole("button", { name: "other", exact: true }).click();
    const otherEditor = admin.getByRole("group", { name: "成员：other" });
    await shoot(admin, "F12a-admin-reset");
    await otherEditor
      .getByRole("button", { name: "恢复为统一配置", exact: true })
      .click();
    const confirm = admin.getByRole("dialog");
    await confirm
      .getByText(
        "将删除此人自己的模型服务与解析服务，含密钥，然后重新打开文献库。",
      )
      .waitFor();
    await confirm
      .getByRole("button", { name: "恢复为统一配置", exact: true })
      .click();
    await otherEditor
      .getByRole("button", { name: "恢复为统一配置", exact: true })
      .waitFor({ state: "detached" });
    await card(other).getByRole("button", { name: "重试" }).click();
    await other.waitForURL((url) => url.pathname === "/");
    await other.getByLabel("主导航").waitFor();
    // 维护记录 says who restored it (page specs “设置 → 账号”).
    const records = (page: Page) =>
      page.getByRole("group", { name: "维护记录" });
    await member.goto(`${portal.origin}/?view=set&setting=account`);
    await records(member).getByText("你恢复为统一配置").waitFor();
    await other.goto(`${portal.origin}/?view=set&setting=account`);
    await records(other).getByText("管理员把你的服务恢复为统一配置").waitFor();
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 300_000);
