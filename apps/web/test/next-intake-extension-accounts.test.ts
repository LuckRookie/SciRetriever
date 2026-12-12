import { expect, it } from "vitest";
import { WORKBENCH_TEST_PASSWORD } from "../../server/test/workbench-auth-fixture.js";
import { intakeStrings } from "../src/app/strings.js";
import { startPortal } from "./portal-fixture.js";

/**
 * “找文献 → 网页” on a service with accounts (page specs “找文献 · 网页”;
 * technical 10, 9.4): the extension takes the person's own key, made under
 * “设置 → Agent 接入”; the server's key file is the administrator's alone
 * (ADR 0081 §4), so the page does not point there.
 */
it("points the extension at a key made under “设置 → Agent 接入”, never the server's key file, on a service with accounts (E07)", async () => {
  const portal = await startPortal();
  const errors: string[] = [];
  try {
    const context = await portal.browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal.origin);
    await page.getByLabel("用户名", { exact: true }).fill("admin");
    await page
      .getByLabel("密码", { exact: true })
      .fill(WORKBENCH_TEST_PASSWORD);
    await page.getByRole("button", { name: "进入文献库" }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await page.goto(`${portal.origin}/?view=disc`);
    await page.getByRole("tab", { name: "网页", exact: true }).click();
    const step = page.locator(".intake-extension-steps > li").nth(2);
    const where = step.locator("p.ui-description");
    await where.waitFor();
    expect(await where.textContent()).toBe(intakeStrings.agentKeyWhere);
    expect(await step.textContent()).toContain("与钥匙。");
    expect(await step.textContent()).not.toMatch(/web-key|Web 密钥/u);
    expect(errors).toEqual([]);
  } finally {
    await portal.close();
  }
}, 120_000);
