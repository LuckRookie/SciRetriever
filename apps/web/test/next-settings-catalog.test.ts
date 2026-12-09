import { expect, it } from "vitest";
import type { Page } from "playwright";
import {
  ConfigurationProbeSession,
  TypeScriptConfigurationOwner,
} from "../../server/src/configuration/owner.js";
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
it("registers an empty model catalog, binds and probes the saved Browser model, and guards referenced edits and deletion", async () => {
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
    const save = async (name: string) => {
      const response = page.waitForResponse((r) =>
        r.url().includes("/api/configuration/publish-json"),
      );
      await page.getByRole("button", { name, exact: true }).click();
      expect((await response).status()).toBe(200);
    };
    // A number in a row saves as it is left (page specs “设置 → 保存”).
    await tab("获取 PDF");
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
    await tab("模型");
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "模型服务 1 名称", exact: true })
      .fill("vision-fixture");
    await page
      .getByRole("textbox", { name: "模型服务 1 服务地址", exact: true })
      .fill("https://provider.example.test/v1");
    await page.getByRole("button", { name: "添加模型", exact: true }).click();
    await page
      .getByRole("textbox", { name: "模型 1 远程名称", exact: true })
      .fill("remote-vision");
    await select(page, "模型 1 推理强度", "low");
    await check(page, "模型 1 支持图像", true);
    await check(page, "模型 1 流式输出", false);
    await save("保存模型服务");
    await message("模型服务已保存");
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
    // The model page's save kept the number saved before it.
    expect(registered.configuration.sources.metadata.limit).toBe(777);
    // The browser's model is chosen with the others under “模型”.
    await select(page, "浏览器模型", "vision-fixture/remote-vision");
    await save("保存角色绑定");
    await message("运行配置已保存");
    await tab("获取 PDF");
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
    const profileSaved = page.waitForResponse((r) =>
      r.url().includes("/api/configuration/publish-json"),
    );
    await profile.getByRole("button", { name: "保存", exact: true }).click();
    expect((await profileSaved).status()).toBe(200);
    // A switch saves as it flips.
    const switched = page.waitForResponse((r) =>
      r.url().includes("/api/configuration/publish-json"),
    );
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
    await tab("模型");
    const duplicateRevision = (await owner!.read()).revision;
    await page
      .getByRole("button", { name: "添加模型服务", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "模型服务 2 名称", exact: true })
      .fill("vision-fixture");
    await page
      .getByRole("textbox", { name: "模型服务 2 服务地址", exact: true })
      .fill("https://duplicate.example.test/v1");
    await page
      .getByRole("button", { name: "保存模型服务", exact: true })
      .click();
    await message("模型服务名称重复");
    expect((await owner!.read()).revision).toBe(duplicateRevision);
    // Reading the saved values again is under 系统 → 配置.
    await tab("系统");
    await page
      .getByRole("button", { name: "重新读取配置", exact: true })
      .click();
    await page.getByRole("button", { name: "读取保存值", exact: true }).click();
    await tab("模型");
    await expect
      .poll(() =>
        page.getByRole("textbox", { name: /模型服务 \d 名称/ }).count(),
      )
      .toBe(1);
    await page
      .getByRole("textbox", { name: "模型服务 1 服务地址", exact: true })
      .fill("https://provider.example.test/v2");
    await save("保存模型服务");
    await message("模型服务已保存");
    expect(
      (await owner!.read()).configuration.providers["vision-fixture"]?.base_url,
    ).toBe("https://provider.example.test/v2");
    await select(page, "浏览器模型", "未选择");
    const beforeReferenced = (await owner!.read()).revision;
    await page
      .getByRole("textbox", { name: "模型 1 远程名称", exact: true })
      .fill("remote-vision-v2");
    await page
      .getByRole("button", { name: "保存模型服务", exact: true })
      .click();
    await message("已保存的浏览器配置仍引用");
    expect((await owner!.read()).revision).toBe(beforeReferenced);
    await save("保存角色绑定");
    await message("运行配置已保存");
    await save("保存模型服务");
    await message("模型服务已保存");
    expect((await owner!.read()).configuration.models).toHaveProperty(
      "vision-fixture/remote-vision-v2",
    );
    await select(page, "浏览器模型", "vision-fixture/remote-vision-v2");
    await save("保存角色绑定");
    await message("运行配置已保存");
    await tab("获取 PDF");
    beforeProbe = 1;
    await probe();
    expect(calls[1]).toEqual({
      endpoint: "https://provider.example.test/v2/responses",
      model: "remote-vision-v2",
      authorization: `Bearer ${key}`,
    });
    await tab("模型");
    await page.getByRole("button", { name: "移除模型", exact: true }).click();
    await message("模型仍有角色绑定");
    await page
      .getByRole("button", { name: "移除模型服务", exact: true })
      .click();
    await message("该模型服务下仍有模型");
    expect((await owner!.read()).configuration.providers).toHaveProperty(
      "vision-fixture",
    );
    await select(page, "浏览器模型", "未选择");
    await save("保存角色绑定");
    await message("运行配置已保存");
    await page.getByRole("button", { name: "移除模型", exact: true }).click();
    await save("保存模型服务");
    await message("模型服务已保存");
    expect((await owner!.read()).configuration.models).toEqual({});
    await page
      .getByRole("button", { name: "移除模型服务", exact: true })
      .click();
    await save("保存模型服务");
    await message("模型服务已保存");
    expect((await owner!.read()).configuration.providers).toEqual({});
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
