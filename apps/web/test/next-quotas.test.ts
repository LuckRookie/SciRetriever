import { createServer, type Server } from "node:http";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserContext, Page } from "playwright";
import { expect, it } from "vitest";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { startPortal } from "./portal-fixture.js";

/**
 * Monthly quotas of the shared services (page specs “设置 → 账号”, “任务与
 * Agent 会话”; technical 10, 11): a member's 本月用量, the 80% line on the
 * task page, a task paused when the quota is used up, and the
 * administrator's 额度 in the accounts table letting it go on.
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

/** A shared model that reads a bibliography: 100 + 50 tokens a call, slowly. */
async function fakeModel(delayMs: number) {
  let calls = 0;
  const server: Server = createServer(async (request, response) => {
    for await (const _ of request) void _;
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end("{}");
      return;
    }
    calls++;
    await new Promise((done) => setTimeout(done, delayMs));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: `chatcmpl-web-quota-${calls}`,
        object: "chat.completion",
        model: "shared-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify({
                title: `Quota Paper ${calls}`,
                authors: [{ family_name: "Tester", given_name: "Quota" }],
                venue: "Quota Journal",
                publication_year: 2026,
                volume: null,
                issue: null,
                pages: null,
                doi: null,
                publication_form: "journal-article",
                language: "en",
              }),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** The workbench's own client grant for a signed-in browser's cookies. */
async function client(origin: string, context: BrowserContext) {
  const auth = (await context.cookies(origin))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const root = await fetch(origin, { headers: { Cookie: auth } });
  expect(root.status).toBe(200);
  const cookie = [
    auth,
    ...root.headers.getSetCookie().map((value) => value.split(";")[0]!),
  ].join("; ");
  const init = await fetch(`${origin}/api/clients`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(init.status).toBe(201);
  const grant = (await init.json()) as { client_id: string; csrf: string };
  return {
    cookie,
    grant,
    call: (
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      fetch(
        `${origin}${path}${path.includes("?") ? "&" : "?"}client_id=${grant.client_id}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Origin: origin,
            Cookie: cookie,
            ...(body === undefined
              ? {}
              : {
                  "Content-Type": "application/json",
                  "X-Workbench-Csrf": grant.csrf,
                }),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      ),
  };
}

it("shows a member's 本月用量, the 80% line on the task page, a task paused for its quota with 取消任务 only, and lets the administrator raise the quota so it goes on (page specs “设置 → 账号”, “任务与 Agent 会话”)", async () => {
  const model = await fakeModel(6000);
  const portal = await startPortal([
    // 150 a call: one call is 83% of the month, the second uses it up.
    "default_agents_quota = 180",
    "",
    "[providers.sysllm]",
    'api = "openai-chat-completions"',
    `base_url = ${JSON.stringify(model.baseUrl)}`,
    "",
    '[models."sysllm/shared-model"]',
    "stream = false",
    "",
    "[analyze]",
    'model = "sysllm/shared-model"',
  ]);
  const errors: string[] = [];
  try {
    const open = async () => {
      const context = await portal.browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      return { context, page };
    };
    const { page: admin } = await open();
    await admin.goto(portal.origin);
    await signIn(admin, "admin", WORKBENCH_TEST_PASSWORD);
    await admin.waitForURL((url) => url.pathname === "/");
    await admin.goto(`${portal.origin}/?view=set&setting=account`);
    const table = admin.getByRole("table", { name: "账号" });
    const ids: Record<string, string> = {};
    for (const username of ["alice", "carol"]) {
      const before = new Set(await readdir(portal.dataRoot));
      await admin.getByRole("button", { name: "新建账号" }).click();
      const form = admin.getByRole("group", { name: "新建账号" });
      await form.getByLabel("用户名").fill(username);
      await form.getByLabel("初始密码").fill("initial-pass-1");
      await form.getByLabel("再输一次").fill("initial-pass-1");
      await form.getByRole("button", { name: "新建账号" }).click();
      await table.locator(`tr[data-account="${username}"]`).waitFor();
      ids[username] = (await readdir(portal.dataRoot)).find(
        (name) => !before.has(name),
      )!;
    }
    // Carol brings her own Agents service, with its key.
    const carolDir = join(portal.dataRoot, ids.carol!, ".sciretriever");
    await writeFile(
      join(carolDir, "config.toml"),
      [
        "[providers.own]",
        'api = "openai-chat-completions"',
        'base_url = "https://carol-llm.example/v1"',
        "",
        '[models."own/m"]',
        "stream = false",
        "",
        "[analyze]",
        'model = "own/m"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    await writeFile(
      join(carolDir, "credentials.toml"),
      [
        "[providers.own]",
        'api_key = "carol-not-a-real-key"',
        'origin = "https://carol-llm.example"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const member = async (username: string) => {
      const { context, page } = await open();
      await page.goto(portal.origin);
      await signIn(page, username, "initial-pass-1");
      await card(page).getByRole("heading", { name: "设置新密码" }).waitFor();
      await page.getByLabel("当前密码").fill("initial-pass-1");
      await page.getByLabel("新密码", { exact: true }).fill("member-pass-22");
      await page.getByLabel("再输一次").fill("member-pass-22");
      await page.getByRole("button", { name: "保存并进入" }).click();
      await page.waitForURL((url) => url.pathname === "/");
      await page.getByLabel("主导航").waitFor();
      return { context, page };
    };

    // Alice's papers, each needing its bibliography read by the shared model.
    const alice = await member("alice");
    const api = await client(portal.origin, alice.context);
    const paper = async (doi: string, title: string) => {
      expect(
        (
          await api.call("/api/import", {
            format: "csl-json",
            content: JSON.stringify([
              {
                id: doi,
                type: "article-journal",
                title,
                DOI: doi,
                issued: { "date-parts": [[2026]] },
              },
            ]),
          })
        ).status,
      ).toBe(200);
      const found = (await (
        await api.call(
          "/api/v1/query/search",
          {
            protocol_version: 1,
            request: { query: { collection_scope: "all", text: title } },
          },
          { "X-Sciretriever-Protocol-Version": "1" },
        )
      ).json()) as {
        page: { items: { literature: { literature_id: string } }[] };
      };
      const id = found.page.items[0]!.literature.literature_id;
      const upload = await fetch(
        `${portal.origin}/api/maintenance/ingest-pdf?client_id=${api.grant.client_id}`,
        {
          method: "POST",
          headers: {
            Origin: portal.origin,
            Cookie: api.cookie,
            "Content-Type": "application/pdf",
            "X-Workbench-Csrf": api.grant.csrf,
            "X-Sciretriever-Protocol-Version": "1",
            "X-Literature-Id": id,
          },
          body: Buffer.from(workbenchPdf(doi, "published", true)),
        },
      );
      expect(upload.status).toBe(200);
      return id;
    };
    const papers = [
      await paper("10.5555/web-quota-1", "Web Quota Paper One"),
      await paper("10.5555/web-quota-2", "Web Quota Paper Two"),
      await paper("10.5555/web-quota-3", "Web Quota Paper Three"),
    ];
    const catalog = new DatabaseSync(
      join(portal.dataRoot, ids.alice!, ".sciretriever", "catalog.sqlite"),
    );
    try {
      catalog.exec("PRAGMA busy_timeout = 5000;");
      const mark = catalog.prepare(
        "INSERT OR REPLACE INTO literature_needs_metadata(literature_id, set_at, batch_id) VALUES(?, ?, NULL)",
      );
      for (const id of papers) mark.run(id, new Date().toISOString());
    } finally {
      catalog.close();
    }
    const runTask = async (key: string, literatures: string[]) => {
      const created = await api.call("/api/tasks", {
        kind: "processing",
        request: {
          schema_version: 1,
          idempotency_key: key,
          operations: literatures.map((literature_id) => ({
            operation: "read-bibliography-from-text",
            request: { literature_id },
          })),
        },
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { task: { job_id: string } }).task
        .job_id;
      expect((await api.call(`/api/tasks/${id}/start`, {})).status).toBe(202);
      return id;
    };
    const taskState = async (id: string) =>
      (
        (await (await api.call(`/api/tasks/${id}`)).json()) as {
          task: { job: { status: string }; pause_reason?: string };
        }
      ).task;

    // One call: 150 of 180, past 80%.
    const first = await runTask("web-quota-first", [papers[0]!]);
    await expect
      .poll(async () => (await taskState(first)).job.status, {
        timeout: 60_000,
        intervals: [500],
      })
      .toBe("completed");
    const page = alice.page;
    await page.goto(`${portal.origin}/?view=set&setting=account`);
    const usage = page.locator('.settings-usage[data-category="agents"]');
    await expect
      .poll(() => usage.locator(".settings-usage-figures").textContent())
      .toBe("已用 150 / 180");
    expect(await usage.getAttribute("data-warning")).toBe("true");
    const width = await usage
      .locator(".settings-usage-track > i")
      .evaluate((bar) => (bar as HTMLElement).style.width);
    expect(Number.parseFloat(width)).toBeCloseTo(83.3, 0);
    await page
      .getByRole("heading", { name: "本月用量" })
      .evaluate((heading) => heading.scrollIntoView({ block: "start" }));
    await shoot(page, "F12-member-usage");
    // The task page's line, until closed for the month on this browser.
    await page.goto(`${portal.origin}/?view=task`);
    const warning = page.locator(".task-quota-warning", {
      hasText: "本月 Agents 额度已用 80%",
    });
    await warning.waitFor();
    await warning.getByRole("button", { name: "关闭这条提示" }).click();
    await warning.waitFor({ state: "detached" });
    await page.reload();
    await page.locator(".tasks-page").waitFor();
    await page.waitForTimeout(1500);
    expect(await page.locator(".task-quota-warning").count()).toBe(0);

    // Two more calls: the first starts at 150 and uses the month up; the
    // next does not start, and the task pauses for its quota.
    const second = await runTask("web-quota-second", [papers[1]!, papers[2]!]);
    await expect
      .poll(async () => (await taskState(second)).pause_reason, {
        timeout: 60_000,
        intervals: [500],
      })
      .toBe("quota-exhausted");
    // Another browser of Alice's has not closed the line: it says 已用完.
    const elsewhere = await open();
    await elsewhere.context.addCookies(await alice.context.cookies());
    await elsewhere.page.goto(`${portal.origin}/?view=task&task=${second}`);
    const detail = elsewhere.page.getByRole("region", { name: "任务详情" });
    await detail.getByText("额度已用完").first().waitFor();
    expect(
      await detail.locator(".task-quota-paused").first().getAttribute("title"),
    ).toBe("管理员调高额度或下月初会自动继续");
    expect(
      await detail
        .locator(".task-actions")
        .first()
        .getByRole("button")
        .allTextContents(),
    ).toEqual(["取消任务"]);
    await elsewhere.page
      .locator(".task-quota-warning", { hasText: "本月 Agents 额度已用完" })
      .waitFor();
    await shoot(elsewhere.page, "F12-task-quota-paused");

    // Carol's Agents run on her own service: not counted.
    const carol = await member("carol");
    await carol.page.goto(`${portal.origin}/?view=set&setting=account`);
    await carol.page
      .locator(".settings-usage-own", { hasText: "使用你自己的服务，不计额度" })
      .waitFor();

    // The administrator raises Alice's quota in her row: the task goes on.
    await admin.reload();
    const row = table.locator('tr[data-account="alice"]');
    await expect
      .poll(() => row.locator(".settings-account-usage").textContent())
      .toContain("Agents 已用 300 / 180");
    expect(
      await table
        .locator('tr[data-account="carol"] .settings-account-usage')
        .textContent(),
    ).toContain("Agents 自己的服务");
    // Where each limit comes from: both the service's default so far, so
    // there is nothing to restore.
    const sources = (scope: typeof row) =>
      scope.locator(".settings-quota-source").allTextContents();
    expect(await sources(row)).toEqual(["默认", "默认"]);
    await admin.getByRole("button", { name: "额度：alice" }).click();
    const editor = admin.getByRole("group", { name: "额度：alice" });
    expect(await sources(editor)).toEqual(["默认", "默认"]);
    expect(
      await editor.getByRole("button", { name: "恢复默认" }).isDisabled(),
    ).toBe(true);
    const agents = editor.getByLabel("Agents额度");
    expect(await agents.inputValue()).toBe("180");
    await agents.fill("1000");
    await editor.getByRole("button", { name: "保存额度" }).click();
    await editor.waitFor({ state: "detached" });
    await expect
      .poll(() => row.locator(".settings-account-usage").textContent())
      .toContain("Agents 已用 300 / 1,000");
    // Only the kind changed is set for her; 文件解析 keeps the default.
    expect(await sources(row)).toEqual(["单独设置", "默认"]);
    await expect
      .poll(
        () => detail.locator(".task-detail-header .ui-badge").textContent(),
        { timeout: 30_000, intervals: [250] },
      )
      .toBe("进行中");
    await expect
      .poll(async () => (await taskState(second)).job.status, {
        timeout: 60_000,
        intervals: [500],
      })
      .toBe("completed");

    // 恢复默认: back to 180 for the month.
    await admin.getByRole("button", { name: "额度：alice" }).click();
    expect(await sources(editor)).toEqual(["单独设置", "默认"]);
    expect(
      await editor.getByRole("button", { name: "恢复默认" }).isDisabled(),
    ).toBe(false);
    await table.scrollIntoViewIfNeeded();
    await shoot(admin, "F12-admin-quota");
    await editor.getByRole("button", { name: "恢复默认" }).click();
    await editor.waitFor({ state: "detached" });
    await expect
      .poll(() => row.locator(".settings-account-usage").textContent())
      .toContain("/ 180");
    expect(await sources(row)).toEqual(["默认", "默认"]);
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
    await model.close();
  }
}, 300_000);
