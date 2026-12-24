import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WritingChange, WritingVersion } from "@sciretriever/contracts";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  editor,
  endOf,
  manuscriptPath,
  withWriting,
} from "./writing-page-fixture.js";
import type { WritingService } from "./writing-service-fixture.js";

// Page specs “历史”, over versions written here.
let w: Awaited<ReturnType<typeof nextWorkspace>>;
beforeAll(async () => {
  w = await nextWorkspace();
}, 120_000);
afterAll(async () => {
  await w?.close();
});
const A = { account_id: "a", display_name: "段嘉" },
  B = { account_id: "b", display_name: "周琳" };
const lines = (count: number) => "A line of the paper.\n".repeat(count);
const run = (
  kind: WritingChange["kind"],
  text: string,
  by: string | null = null,
): WritingChange => ({ kind, text, by });

/** Written yesterday: versions 2 and 3 in one go, a figure after them, and the first of all. */
async function past(service: WritingService) {
  service.people = [A, B];
  const item = service.add(
    "Ribbons",
    {
      "main.tex": lines(40),
      "refs.bib": "@article{a}\n",
      "gap.png": await readFile("tests/fixtures/writing/figures/gap.pdf"),
    },
    {
      members: [
        { ...A, role: "owner" },
        { ...B, role: "viewer" },
      ],
    },
  );
  const main = service.fileId(item, "main.tex"),
    gap = service.fileId(item, "gap.png");
  const at = (hour: number, minute: number) => {
    const time = new Date();
    time.setDate(time.getDate() - 1);
    time.setHours(hour, minute, 0, 0);
    return time.toISOString();
  };
  const version = (
    number: number,
    from: string,
    to: string,
    more: Partial<WritingVersion>,
  ): WritingVersion => ({
    version: number,
    from,
    at: to,
    name: null,
    reason: "written",
    restored: null,
    by: [A],
    files: [
      {
        file_id: main,
        path: "main.tex",
        state: "changed",
        inserted: 30,
        deleted: 9,
      },
    ],
    ...more,
  });
  item.versions = [
    version(4, at(12, 0), at(12, 1), {
      files: [
        {
          file_id: gap,
          path: "gap.png",
          state: "changed",
          inserted: 0,
          deleted: 0,
        },
      ],
    }),
    version(3, at(10, 20), at(10, 25), { by: [B] }),
    version(2, at(10, 0), at(10, 5), {}),
    version(1, at(9, 0), at(9, 0), { reason: "imported" }),
  ];
  const text = { path_before: null, kind: "text", state: "changed" } as const;
  item.changes = {
    "3-4": [
      { ...text, file_id: gap, path: "gap.png", kind: "asset", changes: null },
    ],
    // Less than the two versions one by one.
    "1-3": [
      {
        ...text,
        file_id: main,
        path: "main.tex",
        changes: [
          run("keep", lines(20)),
          run("delete", "old", "a"),
          run("insert", "newer", "b"),
          run("keep", ` words.\n${lines(20)}`),
          run("insert", "The end.\n", "a"),
        ],
      },
    ],
  };
  const picture = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const number of [3, 4]) item.kept.set(`${number}/${gap}`, picture);
  return { item, main };
}

it("shows what changed, takes one place back, and goes back to a version", () =>
  withWriting(w, async ({ page, service }) => {
    const { item, main } = await past(service);
    await page.goto(manuscriptPath(w, item.id));
    await endOf(page, "A line of the paper.");
    const button = page.getByRole("button", { name: "历史", exact: true }),
      list = page.getByRole("region", { name: "历史" }),
      shown = page.getByRole("region", { name: "那时的改动" });
    await button.click();
    // The newest first, which is how it is now: a figure put in another's place.
    await expect.poll(() => shown.getByRole("img").count()).toBe(2);
    expect(await shown.getByRole("figure").allTextContents()).toEqual([
      "原来的",
      "换上的",
    ]);
    expect(await shown.getByRole("button", { name: "恢复整份" }).count()).toBe(
      0,
    );

    const together = list
      .getByRole("button", { name: /^10:00–10:25/u })
      .filter({ hasText: "main.tex" });
    expect(await together.textContent()).toContain(
      "main.tex 加 60 字，删 18 字",
    );
    await together.click();
    await shown.locator(".cm-came").first().waitFor();
    // Put together, it is less than the sum: both places say so.
    await expect
      .poll(() => together.textContent())
      .toContain("main.tex 加 14 字，删 3 字");
    await page
      .getByRole("complementary", { name: "改动的文件" })
      .getByText("+14 −3")
      .waitFor();
    expect(await shown.locator(".cm-gone").getAttribute("title")).toBe(
      "你 删的",
    );
    expect(await shown.locator(".cm-came").first().getAttribute("title")).toBe(
      "周琳 加的",
    );
    await shown.getByRole("button", { name: "前面 17 行没有改动" }).click();
    await expect
      .poll(() => shown.getByRole("button", { name: /^前面/u }).count())
      .toBe(0);

    await shown.locator(".cm-came").first().click();
    const takeBack = shown.getByRole("button", { name: "撤回这处改动" });
    service.refuseRestore = "writing-changed-since";
    await takeBack.click();
    await page.getByText("这一处后来又改过，没有撤回").waitFor();
    await takeBack.click();
    await page.getByText("已撤回这处改动").waitFor();
    const taken = {
      version: 3,
      file_id: main,
      change: { from: 1, index: 1 },
    };
    expect(service.restores).toEqual([taken, taken]);
    // What is looked at stays, with a newer line over it.
    await list.getByText("撤回了一处改动").waitFor();
    expect(await together.getAttribute("aria-current")).toBe("true");

    await shown.getByRole("button", { name: "恢复整份" }).click();
    const sure = page.getByRole("dialog", { name: "恢复整份" });
    await sure.getByText("现在的内容会先留一版").waitFor();
    await sure.getByRole("button", { name: "恢复整份" }).click();
    await page.getByText(/^整份已恢复到/u).waitFor();
    expect(service.restores.at(-1)).toEqual({ version: 3 });

    // Closed, the source is where it was, and is written in at once.
    await page.keyboard.press("Escape");
    await expect.poll(() => list.count()).toBe(0);
    await editor(page).focus();
    await page.keyboard.type("!");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toMatch(/^A line of the paper\.!\n/u);
  }));

it("gives a version a name, by which it has a line of its own", () =>
  withWriting(w, async ({ page, service, as }) => {
    const { item } = await past(service);
    await page.goto(manuscriptPath(w, item.id));
    await editor(page).waitFor();
    await page.getByRole("button", { name: "历史", exact: true }).click();
    const rows = page
      .getByRole("region", { name: "历史" })
      .getByRole("listitem");
    await expect.poll(() => rows.count()).toBe(3);
    await rows.nth(1).hover();
    await rows
      .nth(1)
      .getByRole("button", { name: /这一版的操作$/u })
      .click();
    await page.getByRole("menuitem", { name: "起名…" }).click();
    await page.getByRole("textbox", { name: "名字" }).fill("给导师看");
    await page.keyboard.press("Enter");
    await expect.poll(() => rows.count()).toBe(4);
    expect(await rows.nth(1).textContent()).toContain("给导师看");
    expect(item.versions.map(({ name }) => name)).toEqual([
      null,
      "给导师看",
      null,
      null,
    ]);

    // A reader sees it all and changes none of it.
    const reader = await as("b");
    await reader.goto(manuscriptPath(w, item.id));
    await editor(reader).waitFor();
    await reader.getByRole("button", { name: "历史", exact: true }).click();
    await reader.getByRole("button", { name: /从 Overleaf 导入/u }).click();
    await expect
      .poll(() =>
        reader.getByRole("button", { name: /恢复|起名|这一版的操作/u }).count(),
      )
      .toBe(0);
  }));
