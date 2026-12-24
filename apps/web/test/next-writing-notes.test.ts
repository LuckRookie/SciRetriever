import { afterAll, beforeAll, expect, it } from "vitest";
import type { Page } from "playwright";
import type { WritingMember } from "@sciretriever/contracts";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  editor,
  endOf,
  manuscriptPath,
  saved,
  withWriting,
} from "./writing-page-fixture.js";
import type { WritingService } from "./writing-service-fixture.js";

// Page specs “批注”: notes on the text, over one service in memory.
let w: Awaited<ReturnType<typeof nextWorkspace>>;
beforeAll(async () => {
  w = await nextWorkspace();
}, 120_000);
afterAll(async () => {
  await w?.close();
});
const TEXT =
  "The edge decides the gap.\nWe propose a spin splitter here.\nThe last line.\n";
const PEOPLE = [
  { account_id: "a", display_name: "段嘉" },
  { account_id: "b", display_name: "周琳" },
];
function shared(
  service: WritingService,
  role: WritingMember["role"] = "editor",
  text = TEXT,
) {
  service.people = PEOPLE;
  return service.add(
    "Ribbons",
    { "main.tex": text, "methods.tex": "How it was done.\n" },
    {
      members: [
        { ...PEOPLE[0]!, role: "owner" },
        { ...PEOPLE[1]!, role },
      ],
    },
  );
}
const open = async (page: Page, id: string) => {
  await page.goto(manuscriptPath(w, id));
  await editor(page).first().waitFor();
};
/** Chooses these words of a line by the keyboard, as a person would. */
async function choose(page: Page, line: string, words: string) {
  await page.locator(".cm-line", { hasText: line }).first().click();
  await page.keyboard.press("Home");
  const before = line.indexOf(words);
  for (let i = 0; i < before; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.down("Shift");
  for (let i = 0; i < words.length; i++)
    await page.keyboard.press("ArrowRight");
  await page.keyboard.up("Shift");
}
const comment = (page: Page) =>
  page.getByRole("textbox", { name: "意见", exact: true });
const words = (page: Page) =>
  page.getByRole("textbox", { name: "原文，可以直接改" });
const send = (page: Page) => page.getByRole("button", { name: "发表" });
const noted = (page: Page) => page.locator(".cm-line [data-note]");
const card = (page: Page) => page.getByRole("group", { name: /的批注$/u });
/** Begins a note on the first two lines, all of their words chosen to be written over. */
async function rewriteTwoLines(page: Page) {
  const line = "The edge decides the gap.";
  await choose(page, line, line);
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.up("Shift");
  await page.keyboard.press("Control+Alt+m");
  await words(page).click();
  await page.keyboard.press("Control+a");
}
const tab = (page: Page, name: RegExp | string) =>
  page.getByRole("tab", { name, exact: typeof name === "string" });
const LINE = "We propose a spin splitter here.";
const main = (service: WritingService, item: ReturnType<typeof shared>) =>
  service.text(item, "main.tex").toString();

it("puts a proposal of one person's into the text once another accepts it", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service);
    await open(page, item.id);
    const other = await as("b");
    await open(other, item.id);
    expect(await tab(page, "批注").count()).toBe(1);
    await choose(other, LINE, "spin splitter");
    await other.getByRole("button", { name: "批注", exact: true }).click();
    // Nothing said yet; the cursor waits in the comment.
    expect(await send(other).isDisabled()).toBe(true);
    await other.keyboard.type("先说它是什么。");
    expect(await comment(other).inputValue()).toBe("先说它是什么。");
    await words(other).click();
    await other.keyboard.press("Control+Home");
    await other.keyboard.type("ideal ");
    // What came is marked as it is typed.
    expect(await words(other).locator(".cm-came").innerText()).toBe("ideal ");
    for (let i = 0; i < 4; i++) await other.keyboard.press("Delete");
    expect(await words(other).locator(".cm-gone").innerText()).toBe("spin");
    await send(other).click();
    await expect.poll(() => send(other).count()).toBe(0);
    // Not in the text itself until somebody takes it.
    expect(main(service, item)).toBe(TEXT);
    for (const one of [page, other]) {
      await tab(one, "批注 1").waitFor();
      expect(await noted(one).allInnerTexts()).toEqual(["spin", "ideal "]);
    }

    await noted(page).first().click();
    await card(page).getByText("先说它是什么。").waitFor();
    await noted(page).first().click();
    await expect.poll(() => card(page).count()).toBe(0);
    await noted(page).first().click();
    await page.getByRole("button", { name: "采用" }).click();
    for (const one of [page, other]) {
      await tab(one, "批注").waitFor();
      await expect.poll(() => noted(one).count()).toBe(0);
      expect(await editor(one).innerText()).toContain(
        "We propose a ideal  splitter here.",
      );
    }
    expect(main(service, item)).toBe(
      TEXT.replace("spin splitter", "ideal  splitter"),
    );
    // Only the list has it now, and can take it up again.
    await tab(other, "批注").click();
    await other.getByText("没有未处理的批注。").waitFor();
    await other.getByRole("button", { name: "未处理" }).click();
    await other.getByRole("menuitem", { name: "已处理" }).click();
    await other
      .getByRole("list", { name: "main.tex" })
      .getByRole("button", { name: /已采用/u })
      .click();
    await card(other).getByText("段嘉 采用了").waitFor();
    await other.getByRole("button", { name: "重新打开" }).click();
    await tab(page, "批注 1").waitFor();
  }));

it("marks only the words a proposal changes, in the text, on the card and in the list", () =>
  withWriting(w, async ({ page, service }) => {
    const item = shared(service);
    await open(page, item.id);
    await rewriteTwoLines(page);
    const after =
      "The edge sets the gap \\cite{Son2006}.\nWe propose a splitter here.";
    await page.keyboard.insertText(after);
    const gone = ["decides", " spin"],
      came = ["sets", " \\cite{Son2006}"];
    expect(await words(page).locator(".cm-gone").allTextContents()).toEqual(
      gone,
    );
    const inPreview = await words(page).locator(".cm-came").allTextContents();
    expect(inPreview.join("")).toBe(came.join(""));
    await send(page).click();
    await tab(page, "批注 1").waitFor();

    const text = editor(page).first(),
      inText = (kind: string) => text.locator(kind).allTextContents();
    expect(await inText(".cm-gone")).toEqual(gone);
    expect(await inText(".cm-came")).toEqual(came);
    // What stays is text like any other; what changes opens the card.
    const at = (words: string) =>
      text.getByText(words, { exact: false }).first();
    await at("splitter here.").click({ position: { x: 4, y: 8 } });
    expect(await card(page).count()).toBe(0);
    await text.locator(".cm-came").first().click();
    await page.getByRole("button", { name: "采用" }).waitFor();
    // Already seen above it.
    expect(await card(page).locator("del, ins").count()).toBe(0);
    await page.keyboard.press("Escape");
    // Writing beside it, and going back over it by the keyboard.
    await endOf(page, "We propose");
    await page.keyboard.type(" Now.");
    const back = " splitter here. Now.".length;
    for (let i = 0; i < back; i++) await page.keyboard.press("ArrowLeft");
    expect(await inText(".cm-came")).toEqual(came);
    await page.keyboard.type("X");
    expect(main(service, item)).toContain("a spinX splitter here. Now.");
    // Other words now: nothing is proposed among them.
    await expect.poll(() => inText(".cm-gone, .cm-came")).toEqual([]);
    const line = page.locator(".writing-notes-line");
    await tab(page, "批注 1").click();
    expect(await line.locator("del").allTextContents()).toEqual(gone);
    expect(await line.locator("ins").allTextContents()).toEqual(came);
    await tab(page, "成稿").click();
    await endOf(page, "We propose");
    for (let i = 0; i < back; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect.poll(() => inText(".cm-gone")).toEqual(gone);

    await noted(page).first().click();
    await page.getByRole("button", { name: "采用" }).click();
    await expect.poll(() => noted(page).count()).toBe(0);
    expect(main(service, item)).toBe(`${after} Now.\nThe last line.\n`);
  }));

it("keeps what was written when the words changed meanwhile or the line is down", () =>
  withWriting(w, async ({ page, service }) => {
    const item = shared(service);
    await open(page, item.id);
    await choose(page, LINE, "spin splitter");
    await page.keyboard.press("Control+Alt+m");
    await page.keyboard.type("Say what it is.");
    await words(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" of ours");
    // Changed by somebody else, and not heard of here yet.
    service.silent = true;
    const text = service.text(item, "main.tex");
    item.lines.forEach((line) => item.lines.delete(line));
    text.insert(text.toString().indexOf("splitter"), "wave ");
    await send(page).click();
    await page.getByText("这段字刚被别人改过，没有发表。").waitFor();
    expect(await comment(page).inputValue()).toBe("Say what it is.");
    service.silent = false;
    await service.setDown(true);
    await page.context().setOffline(true);
    await page.getByText("离线，连上以后才能发送。写好的内容留着。").waitFor();
    expect(await send(page).isDisabled()).toBe(true);
    await service.setDown(false);
    await page.context().setOffline(false);
    await page.getByRole("button", { name: "换成现在的原文" }).click();
    expect(await comment(page).inputValue()).toBe("Say what it is.");
    expect(await words(page).locator(".cm-gone").innerText()).toBe("wave ");
    // Put away unsent and come back to: another one has to wait.
    await page.keyboard.press("Escape");
    await comment(page).press("Escape");
    await expect.poll(() => comment(page).count()).toBe(0);
    await choose(page, "The last line.", "last");
    await page.keyboard.press("Control+Alt+m");
    await page.getByText("上一条批注还没有发表").waitFor();
    expect(await comment(page).inputValue()).toBe("Say what it is.");
    await send(page).click();
    await tab(page, "批注 1").waitFor();
    expect(item.notes.notes[0]).toMatchObject({
      quote: "spin wave splitter",
      replacement: "spin splitter of ours",
    });
  }));

it("keeps a reply and its cursor while others write, settle and delete", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service);
    const other = await as("b");
    await open(other, item.id);
    await choose(other, LINE, "spin splitter");
    await other.keyboard.press("Control+Alt+m");
    await other.keyboard.type("Which one?");
    await other.keyboard.press("Control+Enter");
    await tab(other, "批注 1").waitFor();
    await open(page, item.id);
    await noted(page).first().click();
    const reply = page.getByRole("textbox", { name: "回复" });
    await reply.click();
    await page.keyboard.type("The one ");
    const line = page.locator(".cm-line", { hasText: LINE.slice(0, 10) });
    const gap = async () =>
      (await card(page).boundingBox())!.y - (await line.boundingBox())!.y;
    const before = await gap();
    // Lines come above it, and words on its own line.
    await endOf(other, "The edge decides");
    await other.keyboard.type("\nMore.\nAnd more.");
    await endOf(other, "We propose");
    await other.keyboard.type(" Indeed.");
    await page.keyboard.type("of Sanz.");
    await expect.poll(() => line.innerText()).toContain("Indeed.");
    expect(Math.abs((await gap()) - before)).toBeLessThan(2);
    expect(await reply.inputValue()).toBe("The one of Sanz.");
    expect(await reply.evaluate((el) => document.activeElement === el)).toBe(
      true,
    );
    // Its writer deletes it: the reply can still be copied.
    await noted(other).first().click();
    await other.getByRole("button", { name: "这条批注的操作" }).click();
    await other.getByRole("menuitem", { name: "删除…" }).click();
    await other
      .getByRole("dialog")
      .getByRole("button", { name: "删除" })
      .click();
    await expect.poll(() => noted(other).count()).toBe(0);
    await page.getByText("这条批注刚被删除，回复发不出去").waitFor();
    expect(await reply.inputValue()).toBe("The one of Sanz.");
  }));

it("lets a reviewer write notes and leave the text alone, and a viewer only read them", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service, "viewer");
    await open(page, item.id);
    const other = await as("b");
    await open(other, item.id);
    await choose(other, LINE, "spin splitter");
    await other.keyboard.press("Control+Alt+m");
    expect(
      await other.getByRole("button", { name: "批注", exact: true }).count(),
    ).toBe(0);
    expect(await comment(other).count()).toBe(0);

    await page.getByRole("button", { name: "分享" }).click();
    await page.getByRole("button", { name: "只读" }).click();
    await page.getByRole("menuitem", { name: "审阅" }).click();
    await page.getByRole("button", { name: "完成" }).click();
    await other.getByText("你现在可以批注这份稿件，不能改正文").waitFor();
    await expect.poll(() => saved(other).textContent()).toBe("审阅");
    await choose(other, LINE, "spin splitter");
    await other.keyboard.type("x");
    await other.keyboard.press("Control+Alt+m");
    await words(other).click();
    await other.keyboard.press("Control+a");
    await other.keyboard.type("beam splitter");
    await send(other).click();
    await noted(other).first().click();
    // To take it back is the reviewer's, to take it into the text is not.
    await other.getByRole("button", { name: "不用" }).waitFor();
    expect(await other.getByRole("button", { name: "采用" }).count()).toBe(0);
    await other.getByRole("textbox", { name: "回复" }).fill("As in Sanz.");
    await other.getByRole("button", { name: "回复", exact: true }).click();
    expect(main(service, item)).toBe(TEXT);

    // The words change: it can only be done by hand now.
    await noted(page).first().click();
    await card(page).getByText("As in Sanz.").waitFor();
    await page.getByRole("button", { name: "采用" }).waitFor();
    await service.give(item, "b", "viewer");
    service.text(item, "main.tex").insert(TEXT.indexOf("splitter"), "wave ");
    await page.getByText("原文后来改过，请照着手动改").waitFor();
    expect(await page.getByRole("button", { name: "采用" }).count()).toBe(0);
    await card(other).getByText("As in Sanz.").waitFor();
    await expect
      .poll(() => other.getByRole("textbox", { name: "回复" }).count())
      .toBe(0);
  }));

it("lists the notes by file and place, those of a deleted file too", () =>
  withWriting(w, async ({ page, service }) => {
    const item = shared(service);
    await open(page, item.id);
    const add = async (line: string, quote: string, said: string) => {
      await choose(page, line, quote);
      await page.keyboard.press("Control+Alt+m");
      await page.keyboard.type(said);
      await send(page).click();
      await expect.poll(() => send(page).count()).toBe(0);
    };
    await add("The last line.", "last", "Later");
    await add("The edge decides the gap.", "edge", "Sooner");
    await page
      .getByRole("button", { name: "methods.tex", exact: true })
      .click();
    await add("How it was done.", "done", "Elsewhere");
    await tab(page, "批注 3").click();
    const lines = page.locator(".writing-notes-line");
    await expect.poll(() => lines.count()).toBe(3);
    const said = (await lines.allInnerTexts()).map(
      (one) => /Later|Sooner|Elsewhere/u.exec(one)![0],
    );
    expect(said).toEqual(["Sooner", "Later", "Elsewhere"]);
    // To another file, its card open under the line.
    await lines.filter({ hasText: "Later" }).click();
    await card(page).getByText("Later").waitFor();
    expect(await editor(page).first().innerText()).toContain("The last line.");
    await page.keyboard.press("Escape");

    service.remove(item, "methods.tex", "b");
    const gone = lines.filter({ hasText: "Elsewhere" });
    await gone.getByText("原文已删").waitFor();
    await gone.click();
    await gone.getByRole("textbox", { name: "回复" }).waitFor();
    // Put back, its words are found again.
    service
      .files(item)
      .get(service.fileId(item, "methods.tex"))!
      .delete("deleted");
    await expect.poll(() => gone.getByText("原文已删").count()).toBe(0);
  }));

it("takes away the empty line that writing over chosen lines leaves", () =>
  withWriting(w, async ({ page, service }) => {
    const item = shared(service);
    await open(page, item.id);
    await rewriteTwoLines(page);
    await page.keyboard.type("One line.");
    await send(page).click();
    await tab(page, "批注 1").waitFor();
    expect(item.notes.notes[0]!.replacement).toBe("One line.");
  }));

it("tells an Agent's notes from its person's, and takes them back at once", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service),
      file = service.fileId(item, "main.tex");
    const write = (
      account: string,
      agent: string,
      quote: string,
      said: Parameters<typeof item.notes.byAgent>[4],
    ) => item.notes.byAgent(account, agent, file, quote, said);
    write("b", "Claude Code", "gap", {
      text: "Say who found it.",
      replacement: "gap \\cite{Son2006,Yang2007}",
      cites: [
        { key: "Son2006", label: "Son 2006", bib_file: "refs.bib" },
        { key: "Yang2007", label: "Yang 2007", bib_file: "refs.bib" },
      ],
    });
    const answered = write("b", "Claude Code", "edge", { text: "Which?" });
    write("b", "Claude Code", "last", { text: "Is it?" });
    write("b", "Codex", "propose", { text: "Another." });
    write("a", "Claude Code", "spin", { text: "Mine." });
    await open(page, item.id);
    await choose(page, "The last line.", "line");
    await page.keyboard.press("Control+Alt+m");
    await page.keyboard.type("By hand.");
    await send(page).click();
    await tab(page, "批注 6").click();
    const lines = page.locator(".writing-notes-line"),
      line = (words: string) => lines.filter({ hasText: words });
    await line("Say who").getByText("周琳的 Agent").waitFor();
    await line("Mine.").getByText("你的 Agent").waitFor();
    expect(await line("By hand.").getByText("Agent").count()).toBe(0);
    expect(await lines.locator(".writing-avatar[data-agent]").count()).toBe(5);

    const filter = async (now: string, next: string) => {
      await page.getByRole("button", { name: now, exact: true }).click();
      await page.getByRole("menuitem", { name: next }).click();
    };
    await filter("未处理", "只看人写的");
    await expect.poll(() => lines.count()).toBe(1);
    await filter("未处理 · 只看人写的", "只看 Agent 写的");
    await expect.poll(() => lines.count()).toBe(5);

    // One that brings papers.
    await line("Say who").click();
    await card(page).getByText("采用时把 Son 2006 写进 refs.bib").waitFor();
    await card(page).getByText("采用时把 Yang 2007 写进 refs.bib").waitFor();
    await page.getByRole("button", { name: "采用" }).click();
    await expect.poll(() => lines.count()).toBe(4);
    await filter("未处理 · 只看 Agent 写的", "已处理");
    await line("Say who").click();
    await card(page).getByText("采用了").waitFor();
    expect(await card(page).getByText("采用时把").count()).toBe(0);
    await filter("已处理 · 只看 Agent 写的", "未处理");

    // One's own Agent's: taken back, and not put otherwise.
    const more = page.getByRole("button", { name: "这条批注的操作" });
    await line("Mine.").click();
    await card(page).getByText("Mine.").waitFor();
    await more.click();
    expect(await page.getByRole("menuitem").allInnerTexts()).toEqual([
      "收回…",
      "收回这个 Agent 没处理的批注（1）…",
    ]);
    await page.getByRole("menuitem", { name: "收回…" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "收回" })
      .click();
    await expect.poll(() => line("Mine.").count()).toBe(0);

    // Another's: all of that Agent's at once, but for what was answered.
    await line("Which?").click();
    await page.getByRole("textbox", { name: "回复" }).fill("The left one.");
    await page.getByRole("button", { name: "回复", exact: true }).click();
    await expect
      .poll(() => line("Which?").getByText("1 条回复").count())
      .toBe(1);
    await line("Is it?").click();
    await card(page).getByText("Is it?").waitFor();
    await more.click();
    expect(await page.getByRole("menuitem").allInnerTexts()).toEqual([
      "收回这个 Agent 没处理的批注（1）…",
    ]);
    await page.getByRole("menuitem").click();
    await page.getByRole("dialog").getByText("有人回复过的会留下").waitFor();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "收回" })
      .click();
    await page.getByText("已收回 1 条批注").waitFor();
    await expect.poll(() => lines.count()).toBe(2);
    expect(item.notes.notes.map((one) => one.text)).toEqual([
      "Say who found it.",
      "Which?",
      "Another.",
      "By hand.",
    ]);
    // A reviewer has a say over their own Agent's alone.
    await service.give(item, "b", "reviewer");
    write("a", "Claude Code", "decides", { text: "Not yours." });
    const other = await as("b");
    await open(other, item.id);
    await tab(other, "批注 4").click();
    const theirs = (words: string) =>
      other.locator(".writing-notes-line").filter({ hasText: words });
    await theirs("Not yours.").click();
    await card(other).getByText("Not yours.").waitFor();
    expect(
      await other.getByRole("button", { name: "这条批注的操作" }).count(),
    ).toBe(0);
    await theirs("Which?").click();
    await card(other).getByText("Which?").waitFor();
    await other.getByRole("button", { name: "这条批注的操作" }).click();
    await other.getByText("别人回复过，不能收回").waitFor();
    expect(answered.replies).toEqual([]);
  }));

it("lets the owner alone say whether Agents take part", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service);
    await open(page, item.id);
    const other = await as("b");
    await open(other, item.id);
    const says = async (words: string) => {
      await other.getByRole("button", { name: "稿件的操作" }).click();
      const row = other.getByRole("menuitem", { name: words });
      await row.waitFor();
      expect(await row.getAttribute("aria-disabled")).toBe("true");
      await other.keyboard.press("Escape");
    };
    await says("Agent 不能参与");
    await page.getByRole("button", { name: "分享" }).click();
    const dialog = page.getByRole("dialog"),
      toggle = dialog.getByRole("switch", { name: "让 Agent 参与" });
    expect(await toggle.isChecked()).toBe(false);
    // Refused, it goes back and says why.
    service.refuseUpdate = "writing-unavailable";
    await dialog.locator(".ui-switch").click();
    await dialog.getByText("写作服务暂时打不开").waitFor();
    expect(await toggle.isChecked()).toBe(false);
    service.refuseUpdate = null;
    await dialog.locator(".ui-switch").click();
    await expect.poll(() => item.agents).toBe(true);
    await expect.poll(() => toggle.isChecked()).toBe(true);
    expect(await dialog.getByText("写作服务暂时打不开").count()).toBe(0);
    await says("Agent 可以参与");
  }));
