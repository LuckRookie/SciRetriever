import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { ballPair } from "./reader-controls.js";

type Env = Parameters<
  NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"] & {}
>[0];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shots = process.env.SCIRETRIEVER_WEB_F3_SHOTS;
async function shoot(page: Page, name: string) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, `f3-${name}.png`) });
}
const FIRST =
  "# 要点\n\n这是 **加粗** 的文字\n\n- 原料\n- 条件\n\n公式 $a+b$ 在此";
/** Two notes on the fixture paper, the second changed last. */
async function fill(env: Env) {
  const id = env.parseRequest.literature_id;
  const made: string[] = [];
  for (const [title, body] of [
    ["合成路线要点", FIRST],
    ["读书笔记", "第一条。"],
  ] as const) {
    const note = (await env.app.notes.manage({
      operation: "create",
      request: { literature_id: id, title, body },
    })) as { note_id: string };
    made.push(note.note_id);
    await pause(20);
  }
  return made;
}
const param = (page: Page, key: string) =>
  new URL(page.url()).searchParams.get(key);
const ball = (page: Page) =>
  page.locator('.reader-ball-row[data-ball="note"] .reader-ball');
const sheet = (page: Page) => page.locator('.reader-leaf[data-kind="note"]');
type Note = {
  note_id: string;
  body: string;
  title: string | null;
  revision: number;
};

it("opens a note with the 记 ball, alone or beside the text, and writes it in place with autosave (page specs “笔记”, reading-experience 1.9, 3.10)", async () => {
  let id = "",
    notes: string[] = [];
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      notes = await fill(env);
    },
  });
  try {
    const page = w.page;
    // What the service kept, as each save's answer gives it back.
    const saved = new Map<string, Note>();
    page.on("response", async (response) => {
      if (!response.url().includes("/api/v1/maintenance/notes")) return;
      if (!response.ok()) return;
      const note = ((await response.json()) as { result: Note }).result;
      saved.set(note.note_id, note);
    });
    const read = (noteId: string) => {
      const note = saved.get(noteId);
      if (!note) throw new Error("not saved yet");
      return note;
    };
    await page.setViewportSize({ width: 2000, height: 1100 });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    // 记 is the lowest ball. 读 and 译 join once the full text is read,
    // which may be after the PDF is ready.
    await expect
      .poll(() =>
        page
          .locator(".reader-ball-row")
          .evaluateAll((rows) =>
            rows.map((r) => (r as HTMLElement).dataset.ball),
          ),
      )
      .toEqual(["read", "translate", "note"]);
    expect(await ball(page).textContent()).toBe("记");
    // One press: the note changed last, alone on the desk.
    await ball(page).click();
    await expect.poll(() => param(page, "attachment")).toBe(`note:${notes[1]}`);
    expect(param(page, "leaf")).toBeNull();
    await sheet(page).getByText("第一条。").waitFor();
    await sheet(page).getByText("回到正文").waitFor();
    expect(await ball(page).textContent()).toBe("文");
    expect(await sheet(page).locator(".reader-note-title").inputValue()).toBe(
      "读书笔记",
    );
    await shoot(page, "note-alone");
    // The note menu: the other note, and a new one.
    await sheet(page).getByRole("button", { name: "笔记" }).click();
    await page.getByRole("menuitem", { name: /^合成路线要点 · / }).click();
    await expect.poll(() => param(page, "attachment")).toBe(`note:${notes[0]}`);
    // Set as the reading copy sets it: a heading, bold, a list, a formula.
    const set = sheet(page).locator(".note-block:not(.note-block-source)");
    await sheet(page).getByRole("heading", { name: "要点" }).waitFor();
    await sheet(page)
      .locator(".note-block strong", { hasText: "加粗" })
      .waitFor();
    await sheet(page).locator(".note-block .katex").first().waitFor();
    expect(await set.count()).toBe(4);
    // Beside the text: 文/记.
    await page.keyboard.press("Escape");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Shift+J");
    await expect.poll(() => param(page, "leaf")).toBe("beside");
    await page.locator('.reader-surface[data-leaf="beside"]').waitFor();
    expect(await ballPair(ball(page))).toEqual(["文", "记"]);
    await shoot(page, "note-beside");

    // A block pressed shows its Markdown; typing saves after a pause.
    await sheet(page).getByText("的文字").click();
    const box = sheet(page).locator("textarea.note-block-source");
    await box.waitFor();
    expect(await box.inputValue()).toBe("这是 **加粗** 的文字");
    await page.keyboard.press("End");
    await page.keyboard.type("，追加");
    await shoot(page, "editing");
    await expect
      .poll(() => saved.get(notes[0]!)?.body, { timeout: 20_000 })
      .toBe(FIRST.replace("的文字", "的文字，追加"));
    // Enter on an empty line starts a block; ⌘B; a list goes on with Enter.
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect.poll(() => box.inputValue()).toBe("");
    await page.keyboard.type("- 一");
    await page.keyboard.press("Enter");
    await page.keyboard.type("二");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("ControlOrMeta+b");
    expect(await box.inputValue()).toBe("- 一\n- **二**");
    // ↓ on the last line goes to the next block; the body is whole.
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => box.inputValue()).toBe("- 原料\n- 条件");
    await page.keyboard.press("ControlOrMeta+s");
    await expect
      .poll(() => saved.get(notes[0]!)?.body, { timeout: 20_000 })
      .toBe(FIRST.replace("的文字", "的文字，追加\n\n- 一\n- **二**"));
    await sheet(page)
      .locator(".reader-note-meta", { hasText: "已保存" })
      .waitFor();

    // A newer version elsewhere while writing here: saving stops, the
    // writing can be kept as a new note.
    const now = read(notes[0]!);
    await w.env.app.notes.manage({
      operation: "update",
      request: {
        note_id: notes[0]!,
        expected_revision: now.revision,
        body: "别处改过的正文",
      },
    });
    await page.keyboard.type("（我在写）");
    const line = sheet(page).locator(".reader-page-header-line");
    await line
      .getByText(/^此笔记已在别处修改（人工 · .+），你的修改尚未保存。$/u)
      .waitFor();
    await shoot(page, "conflict");
    await line.getByRole("button", { name: "另存为新笔记" }).click();
    await page.getByText("已另存为新笔记").waitFor();
    await expect
      .poll(() => param(page, "attachment"))
      .not.toBe(`note:${notes[0]}`);
    const mine = read(param(page, "attachment")!.slice(5));
    expect(mine.title).toBe("合成路线要点（我的版本）");
    expect(mine.body).toContain("（我在写）");
    await sheet(page).getByText("（我在写）").first().waitFor();

    // A blank sheet becomes a note at its first word, in place.
    const panel = page.getByRole("complementary", { name: "右侧面板" });
    if (!(await panel.isVisible()))
      await page.getByRole("button", { name: "显示信息" }).click();
    await panel.getByRole("tab", { name: /^附件/u }).click();
    await panel.getByRole("button", { name: "添加" }).click();
    await page.getByRole("menuitem", { name: "新建整篇笔记" }).click();
    await expect.poll(() => param(page, "attachment")).toBe("note:new");
    await sheet(page).locator(".note-block-empty").click();
    await page.keyboard.type("新的一条");
    await expect
      .poll(() => param(page, "attachment"), { timeout: 20_000 })
      .toMatch(/^note:[0-9a-f-]{36}$/u);
    // The same text box goes on: nothing was set again.
    await page.keyboard.type("，继续");
    await expect
      .poll(() => saved.get(param(page, "attachment")!.slice(5))?.body, {
        timeout: 20_000,
      })
      .toBe("新的一条，继续");

    // Leaving with writing not saved asks first.
    const notesRoute = (url: URL) =>
      url.pathname === "/api/v1/maintenance/notes";
    await page.route(notesRoute, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          protocol_version: 1,
          code: "operation-unavailable",
        }),
      }),
    );
    await page.keyboard.type("！");
    await sheet(page)
      .locator(".reader-note-meta", { hasText: "未能保存，正在重试" })
      .waitFor();
    await sheet(page).getByRole("button", { name: "关闭笔记" }).click();
    const ask = page.getByRole("dialog", { name: "此笔记有未保存的修改" });
    await ask.waitFor();
    await ask.getByRole("button", { name: "继续编辑" }).click();
    await sheet(page).waitFor();
    await page.unroute(notesRoute);
    await sheet(page)
      .locator(".reader-note-meta", { hasText: "已保存" })
      .waitFor({ timeout: 20_000 });
    await sheet(page).getByRole("button", { name: "关闭笔记" }).click();
    await sheet(page).waitFor({ state: "detached" });
    expect(await ball(page).textContent()).toBe("记");
  } finally {
    await w.close();
  }
}, 240_000);

it("keeps the 记 ball's state for the paper, has no pair on a narrow desk, and opens a library child note beside the text (reading-experience 4.5, page specs “打开”)", async () => {
  let id = "",
    notes: string[] = [];
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      notes = await fill(env);
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1600, height: 900 });
    // From the library: a note opens beside the text.
    const row = page.locator(`.paper-row[data-literature-id="${id}"]`);
    await row.locator(".paper-expand").click();
    await row.locator(".paper-child", { hasText: "合成路线要点" }).click();
    await expect.poll(() => param(page, "attachment")).toBe(`note:${notes[0]}`);
    expect(param(page, "leaf")).toBe("beside");
    await sheet(page).getByRole("heading", { name: "要点" }).waitFor();
    // Opened again without it in the address: the note is beside the text.
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    // Attachments are read after the first page is drawn.
    await expect
      .poll(() => param(page, "attachment"), { timeout: 20_000 })
      .toBe(`note:${notes[0]}`);
    expect(param(page, "leaf")).toBe("beside");
    // Closed, it stays closed next time.
    await sheet(page).getByRole("button", { name: "关闭笔记" }).click();
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page.waitForTimeout(500);
    expect(param(page, "attachment")).toBeNull();
    // Narrow: no pair; J opens the note in the text's place.
    await page.setViewportSize({ width: 900, height: 900 });
    await ball(page).hover();
    expect(
      await page
        .locator('.reader-ball-row[data-ball="note"] .reader-ball-pair')
        .textContent(),
    ).toBe("窗口过窄，无法并排显示两页");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("j");
    await expect.poll(() => param(page, "attachment")).toBe(`note:${notes[0]}`);
    await page
      .locator('.reader-leaf[data-kind="note"][data-placement="alone"]')
      .waitFor();
    await shoot(page, "narrow");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
