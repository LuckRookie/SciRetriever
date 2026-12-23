import type { Page } from "playwright";
import { expect, it } from "vitest";
import { auditText } from "../src/app/data/accounts.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { shoot } from "./page-shots.js";

const output = process.env.SCIRETRIEVER_WEB_REVIEW_OUTPUT;

/** What is said to an Agent: the address and the way in, never a key. */
const invitation = (origin: string) =>
  `请接入我的 SciRetriever 文献库。文献库地址：${origin}。先读安装说明 ${origin}/agent/install.md，按“网页上允许”的方式接入：把安装程序给出的网址和核对码发给我，我在网页上允许后你再继续。`;

it("says how to connect an Agent on a single library, with no key on the page, and 共同视野 under it", async () => {
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1280, height: 900 });
    const asked: string[] = [];
    page.on("request", (request) =>
      asked.push(new URL(request.url()).pathname),
    );
    await page
      .getByRole("navigation", { name: "设置分区" })
      .getByRole("link", { name: "Agent 与扩展", exact: true })
      .click();
    const content = page.locator(".settings-content");
    await content.locator(".settings-shared-view").waitFor();
    // A single-library service has no Agent 钥匙, so none to make by hand.
    const section = await content.evaluate((element) => {
      const own = element.cloneNode(true) as HTMLElement;
      return {
        headings: [...own.querySelectorAll("h2")].map((h) => h.textContent),
        sections: own.querySelectorAll(".ui-row-section").length,
        buttons: [...own.querySelectorAll("button, a[href]")].map(
          (b) => b.textContent,
        ),
        said: own.querySelector(".settings-key-handover-text")?.textContent,
        text: own.textContent ?? "",
      };
    });
    expect(section).toMatchObject({
      headings: ["连接 Agent", "浏览器扩展", "共同视野"],
      sections: 3,
      buttons: ["复制", "下载安装包", "复制扩展页面地址", "复制文献库地址"],
      said: invitation(w.origin),
    });
    for (const gone of [
      "终端",
      "命令",
      "skill",
      "钥匙",
      "web-key",
      "api_key",
      "密钥",
    ])
      expect(section.text).not.toContain(gone);
    // Nothing on the page asks for a package.
    expect(asked.some((path) => path.startsWith("/api/v1/intake/"))).toBe(
      false,
    );
    await shoot(page, output, "settings-single");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("lands the address of the retired 设备连接 on “Agent 与扩展”", async () => {
  const w = await nextWorkspace({
    path: "/?view=set&setting=devices",
    ready: ".settings-shared-view",
  });
  try {
    expect(
      await w.page
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link", { name: "Agent 与扩展", exact: true })
        .getAttribute("aria-current"),
    ).toBe("page");
    const asked: string[] = [];
    w.page.on("request", (request) =>
      asked.push(new URL(request.url()).pathname),
    );
    await w.page.reload();
    await w.page.locator(".settings-shared-view").waitFor();
    expect(asked.some((path) => path.includes("device-connections"))).toBe(
      false,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

const day = (back: number) =>
  new Date(Date.now() - back * 86_400_000).toISOString();
const made = (id: string, name: string, tier?: string) => ({
  key_id: id,
  kind: "agent-key",
  name,
  revocable: true,
  created_at: day(9),
  last_used_at: id === "k1" ? day(1) : null,
  ...(tier ? { tier, tier_editable: true } : {}),
});
const file = (tier?: string) => ({
  key_id: null,
  kind: "key-file",
  name: "原 web 钥匙",
  key_file: "/synthetic/web-key",
  revocable: false,
  created_at: null,
  last_used_at: null,
  ...(tier ? { tier, tier_editable: false } : {}),
});
/**
 * The page on a service with accounts, its key routes answered here (task
 * 228's agreed interface). `answer` replaces the reply to a change of tier.
 */
async function withKeys(
  keys: ReturnType<typeof made | typeof file>[],
  run: (
    page: Page,
    sent: { path: string; body: unknown }[],
    control: { answer?: () => Promise<{ status: number; body: unknown }> },
  ) => Promise<void>,
) {
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
  });
  const sent: { path: string; body: unknown }[] = [],
    control: Parameters<typeof run>[2] = {};
  try {
    const { page } = w;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route("**/auth/status", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), accounts: true },
      });
    });
    await page.route(/\/api\/account/, (route) =>
      route.fulfill({
        json: {
          id: "a1",
          username: "zhangsan",
          display_name: "张三",
          role: "member",
        },
      }),
    );
    await page.route(/\/api\/account\/keys/, async (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.fulfill({ json: { keys } });
      const path = new URL(request.url()).pathname,
        body = request.postDataJSON() as { name?: string; tier?: string };
      sent.push({ path, body });
      if (path.endsWith("/tier")) {
        const reply = await control.answer?.();
        if (reply)
          return route.fulfill({ status: reply.status, json: reply.body });
        const id = path.split("/").at(-2)!;
        Object.assign(keys.find((key) => key.key_id === id)!, body);
        return route.fulfill({ json: { key_id: id, tier: body.tier } });
      }
      const tier = body.tier ?? "read";
      keys.push(made(`k${keys.length + 1}`, body.name!, tier));
      return route.fulfill({
        status: 201,
        json: { key_id: "new", name: body.name, key: "sra_synthetic", tier },
      });
    });
    await page.goto(`${w.origin}/?view=set&setting=agents`);
    await page.getByRole("group", { name: "Agent 钥匙" }).waitFor();
    await run(page, sent, control);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}
const row = (page: Page, name: string) =>
  page.locator(`[data-item="key:${name}"]`);
const tierOf = (page: Page, name: string) =>
  row(page, name).locator("[data-tier]");

it("shows each key's tier and changes it in its opened row: saved at once, by keyboard too, put back with the reason when refused", async () => {
  await withKeys(
    [file("network-process"), made("k1", "我的 Claude", "read")],
    async (page, sent, control) => {
      await expect
        .poll(() => tierOf(page, "我的 Claude").textContent())
        .toBe("只读");
      // The key file's: the highest, nothing to open.
      const fixed = row(page, "原 web 钥匙");
      expect(await fixed.textContent()).toContain("原 Web 密钥");
      expect(await tierOf(page, "原 web 钥匙").textContent()).toBe(
        "联网与加工",
      );
      expect(await fixed.getByRole("button").count()).toBe(0);

      await page.getByRole("button", { name: "我的 Claude" }).click();
      const editor = page.getByRole("group", { name: "钥匙：我的 Claude" });
      const tiers = editor.getByRole("radiogroup", { name: "档位" });
      await tiers.waitFor();
      expect(await tiers.getByRole("radio").count()).toBe(3);
      // What the tier may do is read out with the choice.
      const said = await tiers.getAttribute("aria-describedby");
      expect(await page.locator(`[id="${said}"]`).textContent()).toBe(
        "搜索、阅读、核对引文、看任务进度。",
      );
      await tiers.getByText("整理与导入", { exact: true }).click();
      await editor
        .getByText(
          "只读的全部，加上整理文件夹与标签、写批注、导入文献、移到最近删除。",
        )
        .waitFor();
      await row(page, "我的 Claude").getByText("已保存").waitFor();
      expect(sent).toEqual([
        {
          path: "/api/account/keys/k1/tier",
          body: { tier: "organize-intake" },
        },
      ]);
      expect(await page.getByRole("dialog").count()).toBe(0);
      // When it was made is in the opened row only.
      await editor.getByText(/^创建于 /u).waitFor();

      // Refused: the tier in effect is back, and the row says why.
      control.answer = () =>
        Promise.resolve({
          status: 404,
          body: { code: "agent-key-not-found" },
        });
      await tiers.getByText("联网与加工", { exact: true }).click();
      await row(page, "我的 Claude")
        .getByRole("alert")
        .getByText("这把钥匙已不存在。")
        .waitFor();
      expect(
        await tiers.getByRole("radio", { name: "整理与导入" }).isChecked(),
      ).toBe(true);
      expect(await tierOf(page, "我的 Claude").textContent()).toBe(
        "整理与导入",
      );

      // Two arrow presses while the first is on its way: one after the
      // other, so the last choice is the one that stays.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      control.answer = async () => {
        delete control.answer;
        await held;
        return {
          status: 200,
          body: { key_id: "k1", tier: "network-process" },
        };
      };
      sent.length = 0;
      await tiers.getByRole("radio", { name: "整理与导入" }).focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(() => tierOf(page, "我的 Claude").textContent())
        .toBe("只读");
      expect(sent).toHaveLength(1);
      release();
      await row(page, "我的 Claude").getByText("已保存").waitFor();
      expect(sent.map((item) => item.body)).toEqual([
        { tier: "network-process" },
        { tier: "read" },
      ]);
      expect(await row(page, "我的 Claude").getByRole("alert").count()).toBe(0);
      expect(await tiers.getByRole("radio", { name: "只读" }).isChecked()).toBe(
        true,
      );
    },
  );
}, 90000);

it("keeps the tiers in one column whatever the names' length, the last use whole", async () => {
  const long = "浏览器扩展 · Google Chrome · 12月15日 (2)";
  await withKeys(
    [
      file("network-process"),
      made("k1", long, "network-process"),
      made("k2", "我的 Claude", "read"),
      made("k3", "名".repeat(21), "organize-intake"),
    ],
    async (page) => {
      const list = page.getByRole("group", { name: "Agent 钥匙" });
      for (const width of [2000, 1280, 720]) {
        await page.setViewportSize({ width, height: 900 });
        const seen = await list.evaluate((element) => {
          return [...element.querySelectorAll("[data-tier]")].map((tier) => {
            const used = tier.parentElement!.lastElementChild!;
            return {
              left: tier.getBoundingClientRect().left,
              cut: [tier, used].some((it) => it.scrollWidth > it.clientWidth),
              over:
                used.getBoundingClientRect().left <
                tier.getBoundingClientRect().right,
            };
          });
        });
        expect(seen).toHaveLength(4);
        const lefts = seen.map((item) => item.left);
        expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1);
        for (const item of seen)
          expect(item).toMatchObject({ cut: false, over: false });
      }
      expect(
        await page
          .getByRole("button", { name: long, exact: true })
          .getAttribute("title"),
      ).toMatch(/12月15日 \(2\)\n最近使用 /u);
    },
  );
}, 90000);

const openManual = async (page: Page) => {
  await page.getByRole("button", { name: "连接 Agent" }).click();
  await page.getByRole("button", { name: "改为手动新建钥匙" }).click();
};

it("connects an Agent with words that hold no key, by keyboard, and makes a key by hand only when asked to", async () => {
  await withKeys([made("k1", "我的 Claude", "read")], async (page, sent) => {
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    const add = page.getByRole("button", { name: "连接 Agent" });
    await add.focus();
    await page.keyboard.press("Enter");
    const group = page.getByRole("group", { name: "连接 Agent" });
    const said = invitation(new URL(page.url()).origin);
    expect(
      await group.locator(".settings-key-handover-text").textContent(),
    ).toBe(said);
    expect(await page.getByRole("textbox").count()).toBe(0);
    await shoot(page, output, "settings-connect", [390, 2000, 1280]);
    await group.getByRole("button", { name: "复制" }).click();
    await group.getByRole("button", { name: "已复制" }).waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      said,
    );
    // The form takes its place, the name ready to be typed.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const form = page.getByRole("group", { name: "新建钥匙" });
    await form.waitFor();
    expect(await group.count()).toBe(0);
    await page.keyboard.type("手动的");
    expect(await form.getByLabel("名字").inputValue()).toBe("手动的");
    expect(sent).toEqual([]);
    await shoot(page, output, "settings-manual");
    // Closed and opened again, it starts from the words.
    await add.click();
    await form.waitFor({ state: "detached" });
    await add.click();
    await group.waitFor();
  });
}, 90000);

it("makes a new key 只读 unless another tier is chosen", async () => {
  await withKeys([], async (page, sent) => {
    for (const [name, tier] of [
      ["甲", "只读"],
      ["乙", "联网与加工"],
    ] as const) {
      await openManual(page);
      const form = page.getByRole("group", { name: "新建钥匙" });
      await form.getByLabel("名字").fill(name);
      expect(await form.getByRole("radio", { name: "只读" }).isChecked()).toBe(
        true,
      );
      if (tier !== "只读") await form.getByText(tier, { exact: true }).click();
      await form.getByRole("button", { name: "新建", exact: true }).click();
      await page.getByRole("button", { name: "我已交给 Agent" }).click();
      await expect.poll(() => tierOf(page, name).textContent()).toBe(tier);
    }
    // `read` goes unsaid: it is what the service makes of a name alone.
    expect(sent.map((item) => item.body)).toEqual([
      { name: "甲" },
      { name: "乙", tier: "network-process" },
    ]);
  });
}, 90000);

it("says nothing of tiers on a service that does not", async () => {
  await withKeys([file(), made("k1", "我的 Claude")], async (page) => {
    await page.getByRole("button", { name: "我的 Claude" }).click();
    await page.getByRole("button", { name: "吊销：我的 Claude" }).waitFor();
    await openManual(page);
    await page.getByRole("group", { name: "新建钥匙" }).waitFor();
    expect(await page.locator("[data-tier]").count()).toBe(0);
    expect(await page.getByRole("radiogroup").count()).toBe(0);
  });
}, 90000);

it("writes a changed tier in 维护记录 in the tiers' names", () => {
  const item = (to: string) => ({
    id: "1",
    at: day(0),
    action: "agent-key.tier",
    actorName: "张三",
    actorUsername: "zhangsan",
    detail: { key_id: "k1", key_name: "我的 Claude", from: "read", to },
  });
  expect(auditText(item("organize-intake")).text).toBe(
    "把钥匙「我的 Claude」从 只读 改为 整理与导入",
  );
  expect(auditText(item("later-tier"))).toEqual({
    text: "账号记录",
    raw: "agent-key.tier",
  });
});

it("writes an Agent allowed on the page in 维护记录 with its key's name and tier", () => {
  const item = (tier: string) => ({
    id: "2",
    at: day(0),
    action: "account.agent-grant",
    actorName: "张三",
    actorUsername: "zhangsan",
    detail: { key_id: "k1", key_name: "Claude Code", tier, summary: "" },
  });
  expect(auditText(item("read")).text).toBe(
    "允许 Agent「Claude Code」连接，档位 只读",
  );
  expect(auditText(item("later-tier")).raw).toBe("account.agent-grant");
});
