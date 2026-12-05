import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

it("keeps only 共同视野 on “Agent 与扩展”: no command, sentence, download or key (ADR 0077)", async () => {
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
    await page.getByRole("tab", { name: "Agent 与扩展", exact: true }).click();
    const content = page.locator(".settings-content");
    await content.locator(".settings-shared-view").waitFor();
    // One block, 共同视野, and nothing else in the section (the signed-in
    // browsers below belong to no section).
    const section = await content.evaluate((element) => {
      const own = element.cloneNode(true) as HTMLElement;
      own.querySelector(".settings-browsers")?.remove();
      return {
        headings: [...own.querySelectorAll("h2")].map((h) => h.textContent),
        sections: own.querySelectorAll(".ui-section").length,
        buttons: own.querySelectorAll("button, a[href]").length,
        code: own.querySelectorAll("pre, code").length,
        text: own.textContent ?? "",
      };
    });
    expect(section).toMatchObject({
      headings: ["共同视野"],
      sections: 1,
      buttons: 0,
      code: 0,
    });
    for (const gone of [
      "终端",
      "命令",
      "交给 Agent",
      "skill",
      "扩展安装包",
      "web-key",
      "api_key",
      "密钥",
    ])
      expect(section.text).not.toContain(gone);
    // Nothing on the page asks for a package.
    expect(asked.some((path) => path.startsWith("/api/v1/intake/"))).toBe(
      false,
    );
    const output = process.env.SCIRETRIEVER_WEB_REVIEW_OUTPUT;
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({
        path: join(output, "settings-agents.png"),
        fullPage: true,
      });
    }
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
        .getByRole("tab", { name: "Agent 与扩展", exact: true })
        .getAttribute("aria-selected"),
    ).toBe("true");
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
