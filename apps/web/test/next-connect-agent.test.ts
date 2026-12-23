import type { Page } from "playwright";
import { expect, it } from "vitest";
import { authEntry } from "./auth-entry-fixture.js";
import { card, openConnectPage, ORIGIN } from "./connect-page-fixture.js";
import { shoot } from "./page-shots.js";
import { loginDestination } from "../src/app/data/auth.js";
import { agentName, checkCode } from "../src/app/data/connect.js";

/**
 * “允许 Agent 连接” (page specs) on the login entry's own build, in
 * Chromium, with a stand-in for the library's answers.
 */
const REQUEST = `_____${"A".repeat(38)}`;
const ADDRESS = `/connect/agent?request=${REQUEST}&name=Claude%20Code`;
const EXPIRED = "这个连接请求已失效，请让 Agent 重新发起连接。";
const entry = authEntry();
const open = (options: Partial<Parameters<typeof openConnectPage>[1]> = {}) =>
  openConnectPage(entry, { address: ADDRESS, accounts: true, ...options });
const allow = (page: Page) =>
  page.getByRole("button", { name: "允许", exact: true });
const granted = (seen: { path: string; body: unknown }[]) =>
  seen.filter((r) => r.path.startsWith("/api/agent/grant"));

const output = process.env.SCIRETRIEVER_CONNECT_SHOTS;
it("works the check code out of the request number as the Agent does", () => {
  // The agreed interface's two examples: 32 bytes of zero, and a number
  // whose first four bytes are ff.
  const of = (bytes: Buffer) => checkCode(bytes.toString("base64url"));
  expect(of(Buffer.alloc(32))).toBe("000-000");
  expect(of(Buffer.concat([Buffer.alloc(4, 0xff), Buffer.alloc(28)]))).toBe(
    "ZZZ-ZZZ",
  );
  expect(of(Buffer.from("0123456789abcdef".repeat(4), "hex"))).toBe("04H-MAS");
  for (const wrong of ["", "R".repeat(42), "R".repeat(44), "+".repeat(43)])
    expect(checkCode(wrong)).toBeNull();
});

it("takes the name in the address as plain words, or “Agent”", () => {
  expect(agentName("  Codex ")).toBe("Codex");
  expect(agentName("<b>x</b>")).toBe("<b>x</b>");
  for (const foreign of [
    null,
    " ",
    "a\nb",
    "a\u202eb",
    "a\u0000",
    "名".repeat(22),
  ])
    expect(agentName(foreign)).toBe("Agent");
});

it("asks in the account's name with the code, the name and 只读, and sends what was chosen", async () => {
  const { page, seen, errors } = await open({
    // Nothing in the address chooses a tier.
    address: `${ADDRESS}&tier=network-process`,
  });
  try {
    await page.getByRole("heading", { name: "允许 Agent 连接" }).waitFor();
    expect(await page.title()).toBe("允许 Agent 连接 · SciRetriever");
    await card(page)
      .getByText("让这个 Agent 以 张三（zhangsan）的身份使用你的文献库？")
      .waitFor();
    // Read out as one group: the code and what to do with it.
    const code = page.getByRole("group", { name: "核对码" });
    expect(await code.textContent()).toContain("ZZZ-ZZZ");
    await code
      .getByText(
        "应与 Agent 给你看的一致。不是你刚让 Agent 发起的，或两边不一致，就不要允许。",
      )
      .waitFor();
    await card(page)
      .getByText(
        "它会得到一把自己的钥匙，列在“设置 → Agent 与扩展”里，可以随时改档或收回。",
      )
      .waitFor();
    const name = page.getByLabel("名字");
    expect(await name.inputValue()).toBe("Claude Code");
    const tiers = page.getByRole("radiogroup", { name: "档位" });
    expect(await tiers.getByRole("radio", { name: "只读" }).isChecked()).toBe(
      true,
    );
    await tiers.getByText("搜索、阅读、核对引文、看任务进度。").waitFor();
    await shoot(page, output, "allow-accounts");

    // By keyboard, in the order it is read: the name, 档位, 不允许, 允许.
    await name.focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("书房的 Claude ");
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowRight");
    await tiers
      .getByText(
        "只读的全部，加上整理文件夹与标签、写批注、导入文献、移到最近删除。",
      )
      .waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(
      await allow(page).evaluate((b) => b === document.activeElement),
    ).toBe(true);
    expect(granted(seen)).toEqual([]);
    await page.keyboard.press("Enter");
    await page
      .getByRole("status")
      .getByText("已允许。回到 Agent，告诉它可以继续了。")
      .waitFor();
    expect(granted(seen)).toMatchObject([
      {
        method: "POST",
        path: "/api/agent/grant?client_id=client-1",
        body: {
          request: REQUEST,
          name: "书房的 Claude",
          tier: "organize-intake",
        },
        headers: { "x-workbench-csrf": "csrf-1", origin: ORIGIN },
      },
    ]);
    await shoot(page, output, "allowed");
    // Opened again, it is settled: not asked a second time.
    await page.reload();
    await card(page).getByText("已允许。").waitFor();
    expect(await page.getByRole("button").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("holds 允许 back until the name is one a key can have, a foreign one shown as words", async () => {
  const { page, seen, errors } = await open({
    address: `/connect/agent?request=${REQUEST}&name=${encodeURIComponent("<img src=x onerror=alert(1)>")}`,
  });
  try {
    const name = page.getByLabel("名字");
    await name.waitFor();
    expect(await name.inputValue()).toBe("<img src=x onerror=alert(1)>");
    expect(await card(page).locator("img").count()).toBe(0);
    await name.fill(" ");
    expect(await allow(page).isDisabled()).toBe(true);
    await name.fill("名".repeat(22));
    await card(page).getByText("钥匙名字需为 1–64 个字节。").first().waitFor();
    expect(await allow(page).isDisabled()).toBe(true);
    await name.fill("名".repeat(21));
    await allow(page).click();
    await card(page).getByText("已允许。").waitFor();
    // 只读 is said, not left out: the interface wants all three.
    expect(granted(seen).map((r) => r.body)).toEqual([
      { request: REQUEST, name: "名".repeat(21), tier: "read" },
    ]);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("asks a single library for its key: no name or tier to choose or send", async () => {
  const { page, seen, errors } = await open({ accounts: false });
  try {
    await card(page).getByText("让这个 Agent 使用这个文献库？").waitFor();
    await card(page)
      .getByText("它会得到这个文献库的密钥，能做全部操作。")
      .waitFor();
    await page
      .getByRole("group", { name: "核对码" })
      .getByText("ZZZ-ZZZ")
      .waitFor();
    expect(await page.getByRole("textbox").count()).toBe(0);
    expect(await page.getByRole("radiogroup").count()).toBe(0);
    await shoot(page, output, "allow-single");
    await allow(page).click();
    await card(page).getByText("已允许。").waitFor();
    expect(granted(seen).map((r) => r.body)).toEqual([{ request: REQUEST }]);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 60_000);

it("says how it ended when it is not allowed: refused, no longer good, or 20 keys already", async () => {
  const refused = await open();
  try {
    await refused.page
      .getByRole("button", { name: "不允许", exact: true })
      .click();
    await card(refused.page).getByText("已拒绝，可以关闭这一页。").waitFor();
    expect(granted(refused.seen)).toEqual([]);
  } finally {
    await refused.page.close();
  }
  const used = await open({
    grant: { status: 409, code: "agent-request-used" },
  });
  try {
    await allow(used.page).click();
    await card(used.page).getByText(EXPIRED).waitFor();
    expect(new URL(used.page.url()).searchParams.get("done")).toBeNull();
    await shoot(used.page, output, "expired");
  } finally {
    await used.page.close();
  }
  // Not a request number: no code to compare, so nothing to allow.
  const broken = await open({ address: "/connect/agent?request=abc&name=x" });
  try {
    await card(broken.page).getByText(EXPIRED).waitFor();
    expect(broken.seen).toEqual([]);
  } finally {
    await broken.page.close();
  }
  const full = await open({ grant: { status: 409, code: "agent-key-limit" } });
  try {
    await allow(full.page).click();
    await card(full.page)
      .getByText(
        "你的 Agent 钥匙已满 20 把，请先在“设置 → Agent 与扩展”吊销不用的。",
      )
      .waitFor();
    await full.page.getByRole("button", { name: "打开“Agent 与扩展”" }).click();
    await full.page.waitForURL(
      (url) => url.searchParams.get("setting") === "agents",
    );
  } finally {
    await full.page.close();
  }
}, 90_000);

it("signs a visitor in first and comes back to the same address", async () => {
  expect(loginDestination(`?next=${encodeURIComponent(ADDRESS)}`, ORIGIN)).toBe(
    ADDRESS,
  );
  const { page } = await open({ signedIn: false });
  try {
    await page.waitForURL((url) => url.pathname === "/auth");
    await page.getByLabel("用户名").fill("zhangsan");
    await page.getByLabel("密码", { exact: true }).fill("synthetic-pass");
    await page.getByRole("button", { name: "进入文献库" }).click();
    await page.getByRole("heading", { name: "允许 Agent 连接" }).waitFor();
    const url = new URL(page.url());
    expect(url.pathname + url.search).toBe(ADDRESS);
    expect(await page.getByLabel("名字").inputValue()).toBe("Claude Code");
  } finally {
    await page.close();
  }
}, 60_000);
