import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Locator, Page } from "playwright";
import {
  ConfigurationProbeSession,
  TypeScriptConfigurationOwner,
} from "../../server/src/configuration/owner.js";
import { ProviderModelListError } from "../../server/src/configuration/provider-models.js";
import type { AgentTransport } from "../../server/src/agents/protocol.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

async function select(page: Page, label: string, option: string) {
  await page
    .getByRole("button", { name: new RegExp(label) })
    .and(page.locator('[aria-haspopup="listbox"]'))
    .click();
  await page.getByRole("option", { name: option, exact: true }).click();
}
async function check(
  page: Page,
  name: string,
  checked: boolean,
  role: "checkbox" | "switch" = "checkbox",
) {
  const field = page.getByRole(role, { name, exact: true });
  if ((await field.isChecked()) !== checked) {
    await field.focus();
    await page.keyboard.press("Space");
  }
}
it("registers an empty model catalog, binds and probes the saved Browser model, carries the works through a rename, and guards deletion while a work chooses the model", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  const calls: {
    endpoint: string;
    model: unknown;
    authorization: string | undefined;
  }[] = [];
  const key = "synthetic-catalog-key-never-rendered";
  const transport: AgentTransport = async (request) => {
    const wire = JSON.parse(new TextDecoder().decode(request.body)) as Record<
      string,
      unknown
    >;
    calls.push({
      endpoint: request.endpoint,
      model: wire.model,
      authorization: request.headers.find(
        ([name]) => name.toLowerCase() === "authorization",
      )?.[1],
    });
    return {
      status: 200,
      headers: [["content-type", "application/json"]],
      body: new TextEncoder().encode(
        JSON.stringify({
          object: "response",
          status: "completed",
          model: wire.model,
          output: [
            {
              type: "function_call",
              name: "sciretriever_probe_stop",
              arguments: '{"received":true}',
            },
          ],
          usage: { input_tokens: 4, output_tokens: 2 },
        }),
      ),
    };
  };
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
      probe: async (request, signal) => {
        const session = await ConfigurationProbeSession.create(owner, {
          agent_transport: () => transport,
        });
        try {
          return await session.run(request, {
            authorized: true,
            ...(signal ? { signal } : {}),
          });
        } finally {
          session.close();
        }
      },
    }),
  });
  try {
    const page = w.page;
    // Pressed as its editor unfolds, a button moves away from under the press.
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect((await owner!.read()).configuration.providers).toEqual({});
    expect((await owner!.read()).configuration.models).toEqual({});
    const tab = async (name: string) =>
      page
        .getByRole("navigation", { name: "设置分区" })
        .getByRole("link", { name, exact: true })
        .click();
    const message = async (text: string) =>
      expect
        .poll(() => page.getByRole("status").allTextContents())
        .toContainEqual(expect.stringContaining(text));
    // A number in a row saves as it is left (page specs “设置 → 保存”).
    await tab("文献来源与 PDF");
    const limitSaved = page.waitForResponse((r) =>
      r.url().includes("/api/configuration/publish-json"),
    );
    await page
      .getByRole("textbox", { name: "书目结果上限", exact: true })
      .fill("777");
    await page.keyboard.press("Enter");
    expect((await limitSaved).status()).toBe(200);
    await expect
      .poll(
        async () => (await owner!.read()).configuration.sources.metadata.limit,
      )
      .toBe(777);
    // 模型服务 (page specs “设置 → 模型”): a service is added in the list's
    // last row, its models in its group's last row; each saves at once.
    await tab("模型");
    const published = () =>
      page.waitForResponse((r) =>
        r.url().includes("/api/configuration/publish-json"),
      );
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    const adding = page.getByRole("group", { name: "新的模型服务" });
    await adding
      .getByRole("textbox", { name: "模型服务名称", exact: true })
      .fill("vision-fixture");
    await select(page, "模型服务协议", "OpenAI Responses");
    await adding
      .getByRole("textbox", { name: "模型服务地址", exact: true })
      .fill("https://provider.example.test/v1");
    let saved = published();
    await adding.getByRole("button", { name: "添加", exact: true }).click();
    expect((await saved).status()).toBe(200);
    // Added, its settings open for the key.
    await page
      .getByRole("group", { name: "vision-fixture 的服务设置" })
      .waitFor();
    await page
      .getByRole("button", { name: "为 vision-fixture 添加模型", exact: true })
      .click();
    const newModel = page.getByRole("group", {
      name: "vision-fixture 的新模型",
    });
    await newModel
      .getByRole("combobox", {
        name: "vision-fixture 的新模型 的模型名",
        exact: true,
      })
      .fill("remote-vision");
    await newModel.getByRole("tab", { name: "低", exact: true }).click();
    await check(page, "图像输入", true);
    await check(page, "流式输出", false);
    saved = published();
    await newModel.getByRole("button", { name: "添加", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const registered = await owner!.read();
    expect(registered.configuration.providers).toMatchObject({
      "vision-fixture": {
        api: "openai-responses",
        base_url: "https://provider.example.test/v1",
      },
    });
    expect(registered.configuration.models).toMatchObject({
      "vision-fixture/remote-vision": {
        reasoning: "low",
        image: true,
        stream: false,
      },
    });
    // Saving the model kept the number saved before it.
    expect(registered.configuration.sources.metadata.limit).toBe(777);
    // The browser's model is chosen with the others under 模型分配; the
    // menu shows the model by its name, and the row says where it is from.
    // It is off here, so its row is under 各项工作 with the others.
    await page.getByRole("button", { name: "各项工作", exact: true }).click();
    const browserRow = page.locator('[data-item="assign:browser"]');
    expect(await browserRow.textContent()).toContain("未启用");
    saved = published();
    await page
      .getByRole("button", { name: "浏览器获取 PDF", exact: true })
      .click();
    await page.getByRole("menuitemradio", { name: /^remote-vision/u }).click();
    expect((await saved).status()).toBe(200);
    await expect
      .poll(() => browserRow.textContent())
      .toContain("remote-visionvision-fixture");
    await tab("文献来源与 PDF");
    expect(
      await page
        .getByRole("textbox", { name: "书目结果上限", exact: true })
        .inputValue(),
    ).toBe("777");
    // The browser is turned on once it has a profile: until then its
    // switch is off and says so. The profile is edited in its row.
    const enable = page.getByRole("switch", {
      name: "启用浏览器",
      exact: true,
    });
    expect(await enable.isDisabled()).toBe(true);
    expect(
      await page.locator('[data-item="browser.enabled"]').textContent(),
    ).toContain("先填写浏览器个人资料");
    await page
      .getByRole("button", { name: "浏览器个人资料", exact: true })
      .click();
    const profile = page.getByRole("group", { name: "浏览器个人资料" });
    await profile
      .getByRole("textbox", { name: "浏览器个人资料", exact: true })
      .fill("synthetic-profile");
    const profileSaved = published();
    await profile.getByRole("button", { name: "保存", exact: true }).click();
    expect((await profileSaved).status()).toBe(200);
    // A switch saves as it flips.
    const switched = published();
    await check(page, "启用浏览器", true, "switch");
    expect((await switched).status()).toBe(200);
    expect((await owner!.read()).configuration.browser).toMatchObject({
      enabled: true,
      profile: "synthetic-profile",
      model: "vision-fixture/remote-vision",
    });
    await owner!.credential(
      { namespace: "model", target: "vision-fixture", kind: "set", value: key },
      (await owner!.read()).revision,
    );
    const probe = async () => {
      const before = (await owner!.read()).revision;
      await page
        .getByRole("button", { name: "测试 浏览器模型", exact: true })
        .click();
      expect(calls.length).toBe(beforeProbe);
      await page
        .getByRole("dialog", { name: "测试连接", exact: true })
        .getByRole("button", { name: "测试", exact: true })
        .click();
      await expect.poll(() => calls.length).toBe(beforeProbe + 1);
      await message("测试通过");
      expect((await owner!.read()).revision).toBe(before);
    };
    let beforeProbe = 0;
    await probe();
    expect(calls[0]).toEqual({
      endpoint: "https://provider.example.test/v1/responses",
      model: "remote-vision",
      authorization: `Bearer ${key}`,
    });
    expect(await page.content()).not.toContain(key);
    expect(JSON.stringify(await owner!.read())).not.toContain(key);
    // A second service of the same name cannot be added.
    await tab("模型");
    const duplicateRevision = (await owner!.read()).revision;
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    await adding
      .getByRole("textbox", { name: "模型服务名称", exact: true })
      .fill("vision-fixture");
    await adding
      .getByRole("textbox", { name: "模型服务地址", exact: true })
      .fill("https://duplicate.example.test/v1");
    expect(
      await adding
        .getByRole("button", { name: "添加", exact: true })
        .isDisabled(),
    ).toBe(true);
    expect(await adding.textContent()).toContain("已有同名的模型服务");
    expect((await owner!.read()).revision).toBe(duplicateRevision);
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    // Reading the saved values again is under 系统 → 配置; nothing on the
    // page is a draft, so it asks nothing.
    await tab("系统");
    // What it read comes back only after the save below.
    let release = () => {},
      got = () => {};
    const late = new Promise<void>((done) => (release = done)),
      reading = new Promise<void>((done) => (got = done));
    await page.route(/configuration\/read/u, async (route) => {
      const response = await route.fetch();
      got();
      await late;
      await route.fulfill({ response }).catch(() => undefined);
    });
    await page
      .getByRole("button", { name: "重新读取配置", exact: true })
      .click();
    await reading;
    expect(await page.getByRole("dialog").count()).toBe(0);
    await tab("模型");
    // The service's address is edited from 编辑服务 under its name.
    await page
      .getByRole("button", { name: "编辑服务 vision-fixture", exact: true })
      .click();
    const settings = page.getByRole("group", {
      name: "vision-fixture 的服务设置",
    });
    await settings
      .getByRole("textbox", { name: "vision-fixture 的地址", exact: true })
      .fill("https://provider.example.test/v2");
    saved = published();
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    expect((await saved).status()).toBe(200);
    expect(
      (await owner!.read()).configuration.providers["vision-fixture"]?.base_url,
    ).toBe("https://provider.example.test/v2");
    // The older values do not take the place of the saved ones; the next
    // save goes on from these.
    release();
    await page.unrouteAll({ behavior: "wait" });
    // A model chosen for a work cannot go, nor can its service.
    expect(
      await settings
        .getByRole("button", {
          name: "删除模型服务 vision-fixture",
          exact: true,
        })
        .isDisabled(),
    ).toBe(true);
    await page
      .getByRole("button", { name: "remote-vision", exact: true })
      .click();
    const model = page.getByRole("group", { name: "模型 remote-vision" });
    expect(
      await model
        .getByRole("button", { name: "删除模型 remote-vision", exact: true })
        .isDisabled(),
    ).toBe(true);
    expect(await model.textContent()).toContain("浏览器获取 PDF选了它");
    // Renamed, the works that chose it follow it in the same save.
    await model
      .getByRole("combobox", {
        name: "模型 remote-vision 的模型名",
        exact: true,
      })
      .fill("remote-vision-v2");
    saved = published();
    await model.getByRole("button", { name: "保存", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const renamed = await owner!.read();
    expect(renamed.configuration.models).toHaveProperty(
      "vision-fixture/remote-vision-v2",
    );
    expect(renamed.configuration.models).not.toHaveProperty(
      "vision-fixture/remote-vision",
    );
    expect(renamed.configuration.browser.model).toBe(
      "vision-fixture/remote-vision-v2",
    );
    await tab("文献来源与 PDF");
    beforeProbe = 1;
    await probe();
    expect(calls[1]).toEqual({
      endpoint: "https://provider.example.test/v2/responses",
      model: "remote-vision-v2",
      authorization: `Bearer ${key}`,
    });
    // Once no work chooses it, the model and then its service go, each
    // after asking.
    await tab("模型");
    saved = published();
    await page
      .getByRole("button", { name: "浏览器获取 PDF", exact: true })
      .click();
    await page.getByRole("menuitemradio", { name: "不指定" }).click();
    expect((await saved).status()).toBe(200);
    expect((await owner!.read()).configuration.browser.model).toBeNull();
    // The browser is on and has no default to fall back to: its row stays
    // in sight after coming back, the others under their one line.
    await tab("文献来源与 PDF");
    await tab("模型");
    await page.getByRole("button", { name: "其他工作", exact: true }).waitFor();
    expect(await browserRow.textContent()).toContain("未设置");
    await page
      .getByRole("button", { name: "remote-vision-v2", exact: true })
      .click();
    await page
      .getByRole("button", { name: "删除模型 remote-vision-v2", exact: true })
      .click();
    saved = published();
    await page
      .getByRole("dialog", { name: "删除模型「remote-vision-v2」？" })
      .getByRole("button", { name: "删除", exact: true })
      .click();
    expect((await saved).status()).toBe(200);
    expect((await owner!.read()).configuration.models).toEqual({});
    await page
      .getByRole("button", { name: "编辑服务 vision-fixture", exact: true })
      .click();
    await page
      .getByRole("button", { name: "删除模型服务 vision-fixture", exact: true })
      .click();
    saved = published();
    await page
      .getByRole("dialog", { name: "删除模型服务「vision-fixture」？" })
      .getByRole("button", { name: "删除", exact: true })
      .click();
    expect((await saved).status()).toBe(200);
    expect((await owner!.read()).configuration.providers).toEqual({});
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

const shots = process.env.SCIRETRIEVER_MODEL_SERVICE_SHOTS;
async function shoot(page: Page, name: string, focus?: Locator) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await focus?.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}
it("offers each model its own reasoning levels, fills a new model from what the service lists, words a list that did not come, and fills in a common service (page specs “设置 → 模型”)", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  const asked: string[] = [];
  let hold: Promise<void> | undefined;
  const listed = [
    {
      id: "claude-haiku-9",
      display_name: "Claude Haiku 9",
      image: true,
      adaptive_thinking: true,
      reasoning_levels: ["low", "medium", "high"] as const,
      context_window: 200_000,
      max_output_tokens: 64_000,
    },
    ...Array.from({ length: 230 }, (_, i) => ({
      id: `claude-archive-${i + 1}`,
      context_window: 100_000,
    })),
  ];
  const w = await nextWorkspace({
    path: "/?view=set&setting=models",
    ready: ".settings-content",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      const initial = await owner.read();
      await owner.publishConfiguration(
        {
          ...initial.configuration,
          providers: {
            claude: {
              api: "anthropic-messages",
              base_url: "https://anthropic.example.test/v1",
            },
            gpt: {
              api: "openai-responses",
              base_url: "https://openai.example.test/v1",
            },
          },
          models: {
            "claude/sonnet": {
              reasoning: "high",
              image: false,
              stream: true,
              shared: false,
            },
            "gpt/mini": {
              reasoning: "default",
              image: false,
              stream: true,
              shared: false,
            },
            "gpt/fixed": {
              reasoning: "default",
              reasoning_levels: [],
              image: false,
              stream: true,
              shared: false,
            },
          },
          analyze: { ...initial.configuration.analyze, model: null },
          browser: { ...initial.configuration.browser, model: null },
        },
        initial.revision,
        ["providers", "models", "analyze", "browser"],
      );
      for (const target of ["claude", "gpt"])
        await owner.credential(
          { namespace: "model", target, kind: "set", value: "synthetic-key" },
          (await owner.read()).revision,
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
      listProviderModels: async (provider) => {
        asked.push(provider);
        await hold;
        hold = undefined;
        if (provider !== "claude")
          throw new ProviderModelListError("provider-credential-rejected");
        return {
          provider,
          api: "anthropic-messages",
          endpoint: "https://anthropic.example.test/v1/models",
          models: listed,
          truncated: false,
          total_returned: listed.length,
        };
      },
    }),
  });
  try {
    const page = w.page;
    const segments = (scope: Locator) =>
      scope.getByRole("tab", { includeHidden: true }).allTextContents();
    const published = () =>
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/configuration/publish-json",
      );
    // Anthropic: 默认 (the service decides), then low to max; adaptive
    // thinking beside the other capabilities.
    await page.getByRole("button", { name: "sonnet", exact: true }).click();
    const sonnet = page.getByRole("group", { name: "模型 sonnet" });
    await expect
      .poll(() => segments(sonnet))
      .toEqual(["默认", "低", "中", "高", "很高", "最高"]);
    expect(
      await sonnet
        .getByRole("tab", { name: "默认", exact: true })
        .locator("[title]")
        .getAttribute("title"),
    ).toBe("由服务商决定");
    expect(
      await sonnet.getByRole("checkbox", { name: "自适应思考" }).count(),
    ).toBe(1);
    await shoot(page, "anthropic-model-levels", sonnet);
    // OpenAI: off and minimal too, no adaptive thinking.
    await page.getByRole("button", { name: "mini", exact: true }).click();
    const mini = page.getByRole("group", { name: "模型 mini" });
    await expect
      .poll(() => segments(mini))
      .toEqual(["默认", "关闭", "最低", "低", "中", "高", "很高"]);
    expect(
      await mini.getByRole("checkbox", { name: "自适应思考" }).count(),
    ).toBe(0);
    // A model that takes no level says so instead of the segments.
    await page.getByRole("button", { name: "fixed", exact: true }).click();
    const fixed = page.getByRole("group", { name: "模型 fixed" });
    await fixed.getByText("这个模型不调推理强度", { exact: true }).waitFor();
    expect(await fixed.getByRole("tablist").count()).toBe(0);
    // Editing a model asks the service nothing.
    expect(asked).toEqual([]);

    // 添加模型 on a service with its key asks it once for its models; a
    // name typed before the list comes is filled in when it does.
    let release = () => {};
    hold = new Promise<void>((done) => (release = done));
    const listing = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/configuration/provider-models",
    );
    await page
      .getByRole("button", { name: "为 claude 添加模型", exact: true })
      .click();
    const adding = page.getByRole("group", { name: "claude 的新模型" });
    const name = adding.getByRole("combobox", {
      name: "claude 的新模型 的模型名",
      exact: true,
    });
    // Hidden: what is around an open list is, for assistive tools.
    const checked = (label: string) =>
      adding
        .getByRole("checkbox", {
          name: label,
          exact: true,
          includeHidden: true,
        })
        .isChecked();
    await name.fill("claude-haiku-9");
    release();
    expect((await listing).status()).toBe(200);
    await expect.poll(() => checked("自适应思考")).toBe(true);
    expect(await checked("图像输入")).toBe(true);
    expect(await segments(adding)).toEqual(["默认", "低", "中", "高"]);
    // Typed away from a listed name, what it filled in goes back.
    await name.fill("");
    expect(await checked("自适应思考")).toBe(false);
    expect(await segments(adding)).toEqual([
      "默认",
      "低",
      "中",
      "高",
      "很高",
      "最高",
    ]);
    await adding
      .getByRole("tab", { name: "最高", exact: true, includeHidden: true })
      .click();
    // A long list draws its first 200 and asks for more letters.
    await adding.getByRole("button", { name: "全部选项" }).click();
    const options = page.getByRole("listbox").getByRole("option");
    await expect.poll(() => options.count()).toBe(200);
    await page.getByText("继续输入以缩小范围", { exact: true }).waitFor();
    await shoot(page, "add-model-list");
    await name.fill("haiku");
    await expect.poll(() => options.count()).toBe(1);
    expect(await options.first().textContent()).toBe(
      "Claude Haiku 9上下文 200K · 输出 64K",
    );
    await options.first().click();
    expect(await name.inputValue()).toBe("claude-haiku-9");
    expect(await checked("图像输入")).toBe(true);
    expect(await checked("自适应思考")).toBe(true);
    expect(await segments(adding)).toEqual(["默认", "低", "中", "高"]);
    // 最高 is not one of its levels: back to 默认, nothing to block the save.
    const selectedTab = () =>
      adding.locator('[role="tab"][aria-selected="true"]').textContent();
    expect(await selectedTab()).toBe("默认");
    // An item that says nothing of image or adaptive thinking: off again.
    await name.fill("archive-7");
    await page
      .getByRole("option", { name: "claude-archive-7", exact: true })
      .click();
    expect(await name.inputValue()).toBe("claude-archive-7");
    expect(await checked("图像输入")).toBe(false);
    expect(await checked("自适应思考")).toBe(false);
    await name.fill("haiku");
    await options.first().click();
    expect(await checked("自适应思考")).toBe(true);
    // What was filled in can still be changed.
    await adding.getByRole("tab", { name: "中", exact: true }).click();
    let saved = published();
    await adding.getByRole("button", { name: "添加", exact: true }).click();
    const request = await saved;
    expect(request.status()).toBe(200);
    const body = request.request().postDataJSON() as {
      configuration: { models: Record<string, unknown> };
    };
    expect(body.configuration.models["claude/claude-haiku-9"]).toEqual({
      reasoning: "medium",
      image: true,
      stream: true,
      reasoning_levels: ["low", "medium", "high"],
      adaptive_thinking: true,
    });
    expect(
      (await owner!.read()).configuration.models["claude/claude-haiku-9"],
    ).toMatchObject({
      reasoning: "medium",
      reasoning_levels: ["low", "medium", "high"],
      adaptive_thinking: true,
      image: true,
    });
    // Opened again, the list is the one that came; 重新获取 asks again.
    await page
      .getByRole("button", { name: "为 claude 添加模型", exact: true })
      .click();
    const again = page.getByRole("group", { name: "claude 的新模型" });
    const refetch = again.getByRole("button", {
      name: "重新获取",
      exact: true,
    });
    await refetch.waitFor();
    expect(asked).toEqual(["claude"]);
    await refetch.click();
    await expect.poll(() => asked).toEqual(["claude", "claude"]);
    // The service's address changed: 添加模型 asks it again.
    await page
      .getByRole("button", { name: "编辑服务 claude", exact: true })
      .click();
    const claude = page.getByRole("group", { name: "claude 的服务设置" });
    await claude
      .getByRole("textbox", { name: "claude 的地址", exact: true })
      .fill("https://anthropic.example.test/v2");
    saved = published();
    await claude.getByRole("button", { name: "保存", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await page
      .getByRole("button", { name: "为 claude 添加模型", exact: true })
      .click();
    await expect.poll(() => asked.length).toBe(3);

    // A list that did not come says why in plain words; the name is typed
    // and saved, with the protocol's levels and nothing declared.
    await page
      .getByRole("button", { name: "为 gpt 添加模型", exact: true })
      .click();
    const typed = page.getByRole("group", { name: "gpt 的新模型" });
    await typed
      .getByText("未能获取模型列表：密钥被服务商拒绝", { exact: true })
      .waitFor();
    await typed
      .getByRole("combobox", { name: "gpt 的新模型 的模型名", exact: true })
      .fill("typed-model");
    expect(await segments(typed)).toEqual([
      "默认",
      "关闭",
      "最低",
      "低",
      "中",
      "高",
      "很高",
    ]);
    saved = published();
    await typed.getByRole("button", { name: "添加", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const typedModel = (await owner!.read()).configuration.models[
      "gpt/typed-model"
    ];
    expect(typedModel).toMatchObject({ reasoning: "default" });
    expect(typedModel).not.toHaveProperty("reasoning_levels");
    // An existing model's editor does not repeat why the list did not come.
    await page.getByRole("button", { name: "mini", exact: true }).click();
    const miniAgain = page.getByRole("group", { name: "模型 mini" });
    await miniAgain.waitFor();
    expect(await miniAgain.getByText(/未能获取模型列表/u).count()).toBe(0);

    // 常见服务 fills in the name, protocol and address, still editable.
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    const service = page.getByRole("group", { name: "新的模型服务" });
    await select(page, "常见服务", "anthropic");
    expect(
      await service
        .getByRole("textbox", { name: "模型服务名称", exact: true })
        .inputValue(),
    ).toBe("anthropic");
    expect(
      await service
        .getByRole("textbox", { name: "模型服务地址", exact: true })
        .inputValue(),
    ).toBe("https://api.anthropic.com/v1");
    expect(
      await service
        .getByRole("button", { name: /模型服务协议/u })
        .textContent(),
    ).toContain("Anthropic Messages");
    await select(page, "常见服务", "zhipu（智谱）");
    expect(
      await service
        .getByRole("textbox", { name: "模型服务地址", exact: true })
        .inputValue(),
    ).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(
      await service
        .getByRole("button", { name: /模型服务协议/u })
        .textContent(),
    ).toContain("OpenAI Chat Completions");
    // Edited after a common service was chosen: 自定义, the edits kept.
    await service
      .getByRole("textbox", { name: "模型服务地址", exact: true })
      .fill("https://open.bigmodel.cn/api/paas/v5");
    expect(
      await service.getByRole("button", { name: /常见服务/u }).textContent(),
    ).toContain("自定义");
    expect(
      await service
        .getByRole("textbox", { name: "模型服务名称", exact: true })
        .inputValue(),
    ).toBe("zhipu");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
