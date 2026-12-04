import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { AGENT_INSTALL_URL, WEB_KEY_COMMAND } from "../src/app/data/agents.js";

it("hands over the Web key command and the sentence for an Agent, the extension's package and the address, with no list of connections (ADR 0075)", async () => {
  const w = await nextWorkspace({
    path: "/?view=set",
    ready: ".settings-content",
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("tab", { name: "Agent 与扩展", exact: true }).click();
    const content = page.locator(".settings-content");
    await content
      .getByRole("heading", { name: "Agent", exact: true })
      .waitFor();
    const origin = new URL(w.origin);
    const address = `${origin.protocol}//${origin.hostname}:${origin.port}`;
    const steps = content.locator(".settings-agents-steps > li");
    expect(await steps.count()).toBe(2);
    // 1. The command that stores the key, typed in, never shown.
    expect(WEB_KEY_COMMAND).toBe(
      "mkdir -p ~/.config/sciretriever && chmod 700 ~/.config/sciretriever && (umask 077; printf 'Web 密钥：'; stty -echo; IFS= read -r k; stty echo; echo; [ -n \"$k\" ] && printf '%s' \"$k\" > ~/.config/sciretriever/web-key)",
    );
    expect(await steps.nth(0).locator("pre").textContent()).toBe(
      WEB_KEY_COMMAND,
    );
    await steps
      .nth(0)
      .getByText(
        "密钥只存在你自己的电脑上，不要贴进对话。换了密码或重启后 api_key 变了，重新运行这条命令。",
      )
      .waitFor();
    // 2. One sentence for the Agent: the install page, this library, the key's file.
    expect(AGENT_INSTALL_URL).toBe(
      "https://raw.githubusercontent.com/LuckRookie/SciRetriever/master/docs/agent/install.md",
    );
    const brief = (await steps.nth(1).locator("pre").textContent())!;
    expect(brief).toBe(
      `请按 ${AGENT_INSTALL_URL} 把 ${address} 的文献库接到你这里，密钥在 ~/.config/sciretriever/web-key。打不开 GitHub 时读 ${address}/agent/install.md，是同一份。`,
    );
    for (const gone of ["连接码", "exchange", "curl.conf", "connect.md"])
      expect(await content.textContent()).not.toContain(gone);
    const output = process.env.SCIRETRIEVER_WEB_REVIEW_OUTPUT;
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({
        path: join(output, "settings-agents.png"),
        fullPage: true,
      });
    }
    // Each step copies its own text.
    await page.evaluate(() => {
      const copied: string[] = [];
      Object.assign(window, { __copied: copied });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => void copied.push(text) },
      });
    });
    await steps.nth(0).getByRole("button", { name: "复制" }).click();
    await steps.nth(0).getByRole("button", { name: "已复制" }).waitFor();
    await steps.nth(1).getByRole("button", { name: "复制" }).click();
    await steps.nth(1).getByRole("button", { name: "已复制" }).waitFor();
    // The extension: its package, how to load it, the address to copy.
    const extension = content.locator(".ui-section", {
      has: page.getByRole("heading", { name: "浏览器扩展", exact: true }),
    });
    await extension
      .getByText(
        "在浏览器的扩展页面以开发者模式加载，再在扩展里填地址与 Web 密钥。",
      )
      .waitFor();
    expect(
      await extension.locator(".settings-agents-address").textContent(),
    ).toBe(address);
    await extension.getByRole("button", { name: "复制" }).click();
    expect(
      await page.evaluate(
        () => (window as unknown as { __copied: string[] }).__copied,
      ),
    ).toEqual([WEB_KEY_COMMAND, brief, address]);
    // Before they are built, both downloads say so instead of failing.
    await extension
      .getByRole("button", { name: "下载扩展安装包", exact: true })
      .click();
    await extension.getByText("扩展安装包尚未构建").waitFor();
    await content
      .getByRole("button", { name: "下载 skill", exact: true })
      .click();
    await content.getByText("skill 包尚未构建").waitFor();
    // No list of connections, and nothing asks the library for one.
    expect(await content.locator(".ui-data-table").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("lands the address of the retired 设备连接 on “Agent 与扩展”", async () => {
  const w = await nextWorkspace({
    path: "/?view=set&setting=devices",
    ready: ".settings-agents-steps",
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
    await w.page.locator(".settings-agents-steps").waitFor();
    expect(asked.some((path) => path.includes("device-connections"))).toBe(
      false,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
