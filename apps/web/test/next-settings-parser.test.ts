import { expect, it } from "vitest";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

it("says whether the parsing service runs now, on one row, in 系统 and on 全文处理's MinerU row (page specs “设置 → 系统”)", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  // What the application adds to the configured items; undefined: no answer yet.
  let parser: { reachable: boolean } | undefined = { reachable: false };
  const w = await nextWorkspace({
    path: "/?view=set&setting=system",
    ready: ".settings-content",
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      const { configuration, revision } = await owner.read();
      await owner.publishConfiguration(
        {
          ...configuration,
          parsing: {
            ...configuration.parsing,
            base_url: "http://127.0.0.1:9",
            connection_mode: "loopback",
            model_identity: "mineru",
          },
        },
        revision,
        ["parsing"],
      );
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      read: (signal) => owner.read(signal),
      status: async (signal) => ({
        ...(await owner.status(signal)),
        ...(parser ? { parser } : {}),
      }),
    }),
  });
  try {
    const page = w.page;
    const state = page.getByRole("region", { name: "运行状态" });
    const row = state.locator('[data-item^="status:parsing/"]');
    await row.first().waitFor();
    expect(await row.count()).toBe(1);
    expect(await row.locator(".ui-row-name").textContent()).toBe("解析服务");
    expect(await row.locator(".settings-status").textContent()).toBe(
      "没有运行",
    );
    parser = { reachable: true };
    await state.getByRole("button", { name: "刷新", exact: true }).click();
    await expect
      .poll(() => row.locator(".settings-status").textContent())
      .toBe("正在运行");
    parser = undefined;
    await state.getByRole("button", { name: "刷新", exact: true }).click();
    await expect
      .poll(() => row.locator(".settings-status").textContent())
      .toBe("尚未确认");

    // The page asks again by itself: the state is today's, not the visit's.
    await page
      .getByRole("navigation", { name: "设置分区" })
      .getByRole("link", { name: "全文处理", exact: true })
      .click();
    const mineru = page.locator('[data-item="parsing"] .settings-status');
    expect(await mineru.textContent()).toBe("尚未确认");
    parser = { reachable: false };
    await expect
      .poll(() => mineru.textContent(), { timeout: 20_000 })
      .toBe("没有运行");
  } finally {
    await w.close();
  }
}, 60_000);
