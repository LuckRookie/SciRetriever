import { expect, it } from "vitest";
import type { Page } from "playwright";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * 添加文献 with no bibliographic source in use (page specs “添加文献 · 检索”):
 * “开始查找” stops and the way to the sources stands beside it; while the
 * sources are not read yet, it does not stop.
 */
async function noSources(page: Page, read: Promise<void>) {
  await page.route(
    (url) => url.pathname === "/api/configuration/sources",
    async (route) => {
      await read;
      const response = await route.fetch();
      const value = await response.json();
      for (const row of value.result.rows)
        for (const use of ["topic_search", "reference_query"]) {
          const cell = row.uses[use];
          if (cell.state !== "not-provided")
            row.uses[use] = {
              ...cell,
              state: "available",
              selected: cell.selected === null ? null : false,
              pending_selected: false,
            };
        }
      await route.fulfill({ response, json: value });
    },
  );
}

it("stops “开始查找” when no source is in use, not before the sources are read, and leads the administrator to them", async () => {
  let owner: TypeScriptConfigurationOwner;
  const w = await nextWorkspace({
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
    },
    configuration: () => ({
      runtime_revision: "",
      read: (signal) => owner.read(signal),
      status: (signal) => owner.status(signal),
      publishConfiguration: (configuration, revision, sections, signal) =>
        owner.publishConfiguration(configuration, revision, sections, signal),
      credential: (edit, revision, signal) =>
        owner.credential(edit, revision, signal),
      sourceOperation: (operation, value, signal) =>
        executeConfiguration(owner, operation, value, signal),
    }),
  });
  try {
    const page = w.page;
    let release!: () => void;
    await noSources(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await page.goto(`${w.origin}/?view=disc&way=topic`);
    const start = page.getByRole("button", { name: "开始查找", exact: true });
    await page
      .getByRole("textbox", { name: "主题或检索式" })
      .fill("synthetic spectroscopy");
    // Not read yet: nothing is known, nothing stops.
    expect(await start.isEnabled()).toBe(true);
    const note = page.locator(".intake-submit-note");
    expect(await note.count()).toBe(0);
    release();
    await expect.poll(() => start.isEnabled()).toBe(false);
    expect(await note.textContent()).toBe("书目来源未启用。配置来源");
    // A citation expansion asks for its seeds first.
    await page.getByRole("tab", { name: "指定文献", exact: true }).click();
    await page.getByRole("button", { name: "从引用关系扩展" }).click();
    expect(await note.textContent()).toBe("请选择种子文献");
    await page.getByRole("button", { name: "返回添加文献" }).click();
    await page.getByRole("tab", { name: "按主题查找", exact: true }).click();
    await note.getByRole("button", { name: "配置来源", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("setting"))
      .toBe("acquire");
    await page.getByRole("region", { name: "文献来源", exact: true }).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
