import { describe, expect, it } from "vitest";
import {
  caretFor,
  continueList,
  indentList,
  joinNote,
  linkSelection,
  splitNote,
  wrapSelection,
} from "../src/app/features/reader/attachments/note-blocks.js";

const SAMPLES: Record<string, string> = {
  empty: "",
  blank: "\n\n  \n",
  "one line": "只有一行",
  paragraphs: "第一段第一行\n第一段第二行\n\n第二段\n",
  "leading blanks": "\n\n\n开头有空行",
  "trailing blanks": "末尾有空行\n\n\n\n",
  "crlf-free spaces": "a  \n   \nb\t\n",
  headings: "# 标题\n正文紧跟标题\n## 二级\n\n### 三级 ###\n",
  "nested list":
    "- 一\n  - 一之一\n    - 更深\n- 二\n\n1. 第一\n2. 第二\n   1. 嵌套\n\n- [ ] 待办\n- [x] 已办\n",
  "code fence":
    "说明\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\n~~~\n# 不是标题\n~~~\n后面一段",
  "unclosed fence": "```\n没有结束\n\n仍在代码里",
  "math block":
    "公式如下：\n\n$$\nE = mc^2\n\n\\\\ x\n$$\n\n行内 $a+b$ 公式\n\n$$x^2$$\n结尾",
  table:
    "| 样品 | 密度 |\n| --- | ---: |\n| S-1 | 1.80 |\n| S-2 | 1.91 |\n\n表后一段",
  quote: "> 引文第一行\n> 第二行\n\n> 另一段引文",
  mixed:
    "# 合成路线要点\n\n- 原料：$\\mathrm{NaN_3}$\n- 条件：80 °C\n\n```\nlog\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n\n\n> 注意\n\n$$\n\\rho = 1.9\n$$",
  "no final newline after fence": "```\ncode\n```",
};

describe("note blocks (page specs “笔记”)", () => {
  for (const [name, body] of Object.entries(SAMPLES))
    it(`joins back to the very same text: ${name}`, () => {
      const note = splitNote(body);
      expect(joinNote(note)).toBe(body);
      for (const block of note.blocks) {
        expect(block.text.length).toBeGreaterThan(0);
        expect(/^\n[ \t\n]*$|^$/u.test(block.gap)).toBe(true);
      }
    });

  it("cuts at blank lines, headings, fences and formula blocks", () => {
    const kinds = (body: string) =>
      splitNote(body).blocks.map((b) => [b.kind, b.text]);
    expect(kinds(SAMPLES.headings!)).toEqual([
      ["heading", "# 标题"],
      ["paragraph", "正文紧跟标题"],
      ["heading", "## 二级"],
      ["heading", "### 三级 ###"],
    ]);
    expect(kinds(SAMPLES["code fence"]!)).toEqual([
      ["paragraph", "说明"],
      ["code", "```ts\nconst a = 1;\n\n\nconst b = 2;\n```"],
      ["code", "~~~\n# 不是标题\n~~~"],
      ["paragraph", "后面一段"],
    ]);
    expect(kinds(SAMPLES["math block"]!).map(([kind]) => kind)).toEqual([
      "paragraph",
      "math",
      "paragraph",
      "math",
      "paragraph",
    ]);
    expect(kinds(SAMPLES.table!)[0]![0]).toBe("table");
    expect(kinds(SAMPLES["nested list"]!).map(([kind]) => kind)).toEqual([
      "list",
      "list",
      "list",
    ]);
    expect(kinds(SAMPLES.quote!).map(([kind]) => kind)).toEqual([
      "quote",
      "quote",
    ]);
    expect(splitNote(SAMPLES["leading blanks"]!).lead).toBe("\n\n\n");
  });

  it("stays lossless when a block's text changes and the note is cut again", () => {
    const note = splitNote(SAMPLES.mixed!);
    note.blocks[1]!.text += "\n- 新的一项\n\n新段落";
    const body = joinNote(note);
    expect(joinNote(splitNote(body))).toBe(body);
  });
});

describe("the keys of the note's text box", () => {
  it("continues a list on Enter, numbers counting on, and ends it on an empty item", () => {
    const text = "- 一\n  2. 二";
    expect(continueList(text, 3, 3)).toEqual({
      from: 3,
      to: 3,
      insert: "\n- ",
      selection: [6, 6],
    });
    const end = text.length;
    expect(continueList(text, end, end)?.insert).toBe("\n  3. ");
    expect(continueList("- [x] 完成", 8, 8)?.insert).toBe("\n- [ ] ");
    expect(continueList("- 一\n- ", 6, 6)).toEqual({
      from: 4,
      to: 6,
      insert: "",
      selection: [4, 4],
    });
    expect(continueList("普通一行", 4, 4)).toBeNull();
  });

  it("moves list items in and out by two spaces with Tab and Shift+Tab", () => {
    expect(indentList("- 一\n- 二", 5, 7, false)).toEqual({
      from: 4,
      to: 7,
      insert: "  - 二",
      selection: [7, 9],
    });
    expect(indentList("  - 二", 4, 4, true)?.insert).toBe("- 二");
    expect(indentList("不是列表", 0, 0, false)).toBeNull();
  });

  it("wraps the selection for ⌘B, ⌘I and ⌘K", () => {
    expect(wrapSelection("加粗这里", 2, 4, "**")).toEqual({
      from: 2,
      to: 4,
      insert: "**这里**",
      selection: [4, 6],
    });
    expect(linkSelection("出版社", 0, 3)).toEqual({
      from: 0,
      to: 3,
      insert: "[出版社]()",
      selection: [6, 6],
    });
  });

  it("puts the caret near where the set text was pressed", () => {
    const raw = "这是 **加粗** 的文字";
    const shown = "这是 加粗 的文字";
    expect(caretFor(raw, shown, shown.indexOf("的"))).toBe(raw.indexOf("的"));
    expect(caretFor("", "", 0)).toBe(0);
  });
});
