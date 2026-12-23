import { expect, it } from "vitest";
import {
  TypeScriptConfigurationOwner,
  type ConfigurationProbeResult,
} from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

it("edits the proxy in its row, saves each requester as its switch flips, tests the proxy, and keeps its authentication write-only (page specs “设置 → 网络”)", async () => {
  let owner: TypeScriptConfigurationOwner;
  let probes = 0,
    baseline = "";
  const w = await nextWorkspace({
    path: "/?view=set&setting=network",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      read: (signal) => owner.read(signal),
      status: (signal) => owner.status(signal),
      publishConfiguration: (configuration, baseline, sections, signal) =>
        owner.publishConfiguration(configuration, baseline, sections, signal),
      credential: (edit, baseline, signal) =>
        owner.credential(edit, baseline, signal),
      sourceOperation: (operation, value, signal) =>
        executeConfiguration(owner, operation, value, signal),
      // No real proxy is contacted: the probe answers as a CONNECT that passed.
      probe: async (request) => {
        probes += 1;
        expect(request).toEqual({ owner: "proxy", target: null, image: false });
        // The second test fails: the page says “错误”, the cause on hover.
        if (probes === 2)
          return {
            owner: "proxy",
            target: null,
            egress: "proxy",
            outcome: "failed",
            reason: "proxy-connect-refused",
            execution: { elapsed_ms: 7 },
          } as unknown as ConfigurationProbeResult;
        return {
          owner: "proxy",
          target: null,
          egress: "proxy",
          outcome: "passed",
          execution: { elapsed_ms: 42 },
        } as unknown as ConfigurationProbeResult;
      },
    }),
    ready: '.ui-row-name:has-text("代理地址")',
  });
  try {
    const page = w.page;
    /** A switch is pressed where it shows: its track. */
    const flip = (name: string) =>
      page
        .locator(".ui-switch")
        .filter({ has: page.getByRole("switch", { name, exact: true }) })
        .click();
    const published = () =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          "/api/configuration/publish-json",
      );
    // Without a saved address nothing can be routed, tested or authenticated.
    expect(await page.getByText("先填写并保存代理地址").count()).toBe(1);
    expect(
      await page
        .getByRole("button", { name: "测试代理", exact: true })
        .isDisabled(),
    ).toBe(true);
    expect(await page.getByRole("button", { name: "认证" }).count()).toBe(0);
    // The address opens in its row and saves there.
    await page.getByRole("button", { name: "代理地址", exact: true }).click();
    const address = page.getByRole("group", { name: "代理地址" });
    await address
      .getByRole("textbox", { name: "代理地址", exact: true })
      .fill("127.0.0.1:7890");
    // Only http://主机:端口 is taken.
    expect(
      await address
        .getByRole("button", { name: "保存", exact: true })
        .isDisabled(),
    ).toBe(true);
    await address
      .getByRole("textbox", { name: "代理地址", exact: true })
      .fill("http://127.0.0.1:7890");
    await address.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(async () => (await owner!.read()).configuration.network.proxy)
      .toBe("http://127.0.0.1:7890");
    expect(
      (await owner!.read()).configuration.network.via_proxy.sources,
    ).toEqual([]);
    // Saved, the row folds and shows the address.
    await address.waitFor({ state: "detached" });
    expect(
      await page
        .locator(".ui-row", { hasText: "代理地址" })
        .locator(".ui-row-value")
        .textContent(),
    ).toContain("http://127.0.0.1:7890");

    // 使用代理的服务: each switch saves as it flips, “已保存” beside it.
    let saved = published();
    await flip("浏览器使用代理");
    expect((await saved).status()).toBe(200);
    await page
      .locator(".ui-row", { hasText: "浏览器" })
      .locator(".ui-save-note", { hasText: "已保存" })
      .waitFor();
    await page.getByRole("button", { name: "文献来源", exact: true }).click();
    saved = published();
    await flip("Semantic Scholar");
    expect((await saved).status()).toBe(200);
    await expect
      .poll(async () => (await owner!.read()).configuration.network.via_proxy)
      .toMatchObject({ sources: ["semantic-scholar"], browser: true });
    // The address was saved by its own row and is untouched by the switches.
    expect((await owner!.read()).configuration.network.proxy).toBe(
      "http://127.0.0.1:7890",
    );
    expect(
      await page
        .locator(".ui-row", { hasText: "文献来源" })
        .locator(".ui-row-value")
        .textContent(),
    ).toContain("Semantic Scholar");
    // No block keeps a save of its own.
    expect(await page.getByRole("button", { name: /保存代理/u }).count()).toBe(
      0,
    );

    await page.getByRole("button", { name: "测试代理", exact: true }).click();
    await expect
      .poll(() => page.getByRole("status").allTextContents())
      .toContainEqual("已连通 · 42 ms");
    expect(probes).toBe(1);
    // A failed test reads “错误”; hovering it gives the raw cause, and there
    // are no technical details (page specs “网络”, design core rule 8).
    await page.getByRole("button", { name: "测试代理", exact: true }).click();
    const failed = page.locator(".settings-test-result", { hasText: "错误" });
    await failed.waitFor();
    expect(await failed.getAttribute("title")).toContain(
      "proxy-connect-refused",
    );
    expect(await page.getByRole("button", { name: "技术详情" }).count()).toBe(
      0,
    );
    expect(probes).toBe(2);

    // Authentication is sent once and never shown again.
    const password = "synthetic-proxy-password-never-returned";
    await page.getByRole("button", { name: "认证", exact: true }).click();
    const auth = page.getByRole("group", { name: "代理认证" });
    await auth
      .getByRole("textbox", { name: "代理用户名", exact: true })
      .fill("synthetic-user");
    await auth.getByLabel("代理密码").fill(password);
    await auth.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(async () => (await owner!.status()).network?.proxy_authentication)
      .toBe(true);
    await page
      .locator(".ui-row", { hasText: "认证" })
      .locator(".ui-row-value", { hasText: "已配置" })
      .waitFor();
    expect(await page.locator("body").textContent()).not.toContain(password);
    expect(
      await page.evaluate(() => JSON.stringify(localStorage)),
    ).not.toContain(password);

    // Other sections only show which requesters use the proxy.
    // The source directory is in “获取 PDF” (page specs “设置”).
    await page
      .getByRole("navigation", { name: "设置分区" })
      .getByRole("link", { name: "文献来源与 PDF", exact: true })
      .click();
    const row = page
      .getByRole("region", { name: "文献来源", exact: true })
      .getByRole("row")
      .filter({ hasText: "Semantic Scholar" });
    await expect.poll(() => row.textContent()).toContain("经代理");
    const crossref = page
      .getByRole("region", { name: "文献来源", exact: true })
      .getByRole("row")
      .filter({ hasText: "Crossref" });
    expect(await crossref.textContent()).not.toContain("经代理");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
