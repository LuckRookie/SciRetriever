import { expect, it } from "vitest";
import {
  excerpt,
  proposedRuns,
  wordRuns,
  type WordRun,
} from "../src/app/features/writing/word-changes.js";

// Page specs “只标不同的词”.
/** What goes in [-…-], what comes in {+…+}. */
const marked = (runs: readonly WordRun[]) =>
  runs
    .map(({ kind, text }) =>
      kind === "keep"
        ? text
        : kind === "delete"
          ? `[-${text}-]`
          : `{+${text}+}`,
    )
    .join("");
const changed = (before: string, after: string) =>
  marked(wordRuns(before, after));

it("marks the words that differ and leaves the others", () => {
  expect(
    changed(
      "The gap is set by its edge, and it is open.",
      "The gap is fixed by its edge, and it is closed.",
    ),
  ).toBe(
    "The gap is [-set-]{+fixed+} by its edge, and it is [-open-]{+closed+}.",
  );
  // The words around a change stand several times: they stay all the same.
  expect(
    changed(
      "the size of the gap of the ribbon",
      "the width of the band of the sheet",
    ),
  ).toBe(
    "the [-size-]{+width+} of the [-gap-]{+band+} of the [-ribbon-]{+sheet+}",
  );
  expect(changed("a spin splitter", "an ideal  splitter")).toBe(
    "[-a spin-]{+an ideal +} splitter",
  );
  // A word is one: not a letter of it, nor a digit of a number.
  expect(changed("It has edges of 1.25 eV", "It has edge of 1.2 eV")).toBe(
    "It has [-edges-]{+edge+} of [-1.25-]{+1.2+} eV",
  );
});

it("takes words side by side as one phrase", () => {
  expect(
    changed("We use a spin splitter here.", "We use a beam wave here."),
  ).toBe("We use a [-spin splitter-]{+beam wave+} here.");
});

it("only adds, and only takes away", () => {
  expect(changed("The gap.", "The gap~\\cite{Son2006}.")).toBe(
    "The gap{+~\\cite{Son2006}+}.",
  );
  expect(changed("gap", "the gap that opens at the edge of the ribbon")).toBe(
    "{+the +}gap{+ that opens at the edge of the ribbon+}",
  );
  // Little is left, and nothing is written again.
  expect(
    changed("Nobody needs this long sentence about the gap at all", "gap"),
  ).toBe("[-Nobody needs this long sentence about the -]gap[- at all-]");
  expect(changed("the gap", "")).toBe("[-the gap-]");
  expect(changed("the gap", "the gap")).toBe("the gap");
});

it("reads Chinese by its words, among English too", () => {
  expect(
    changed("纳米带的带隙很大，宽度次要。", "纳米带的带隙很小，宽度次要。"),
  ).toBe("纳米带的带隙[-很大-]{+很小+}，宽度次要。");
  expect(
    changed(
      "本文研究了纳米带的输运性质",
      "本文研究了纳米带的自旋输运性质\\cite{Son2006}",
    ),
  ).toBe("本文研究了纳米带的{+自旋+}输运性质{+\\cite{Son2006}+}");
  expect(
    changed("我们用DFT计算了zigzag纳米带。", "我们用GW计算了zigzag纳米带。"),
  ).toBe("我们用[-DFT-]{+GW+}计算了zigzag纳米带。");
});

it("takes a command with its names as one, and what others are put around as words", () => {
  expect(
    changed(
      "As in~\\cite[p.~3]{Son2006} and \\ref{fig:a}, it is open.",
      "As in~\\cite[p.~3]{Son2006,Yang2007} and \\ref{fig:a}, it is open.",
    ),
  ).toBe(
    "As in~[-\\cite[p.~3]{Son2006}-]{+\\cite[p.~3]{Son2006,Yang2007}+} and \\ref{fig:a}, it is open.",
  );
  expect(changed("the edge", "the \\emph{edge}")).toBe(
    "the {+\\emph{+}edge{+}+}",
  );
  expect(
    changed("\\emph{the old \\cite{a} edge}", "\\emph{the new \\cite{b} edge}"),
  ).toBe("\\emph{the [-old \\cite{a}-]{+new \\cite{b}+} edge}");
  expect(changed("of 5\\% or $\\alpha$ more", "of 5\\% or $\\beta$ more")).toBe(
    "of 5\\% or $[-\\alpha-]{+\\beta+}$ more",
  );
  // Never closed.
  expect(changed("so \\cite{Son is here", "so \\cite{Son was here")).toBe(
    "so \\cite{Son [-is-]{+was+} here",
  );
});

it("goes over line breaks, and shows one that goes or comes", () => {
  expect(
    changed(
      "one gap\nand two\nand three",
      "one gap\nand 2\nand three\nand four",
    ),
  ).toBe("one gap\nand [-two-]{+2+}\nand three{+\nand four+}");
  expect(changed("a long gap\nand more", "a long gap and more")).toBe(
    "a long gap[-\n-]{+ +}and more",
  );
});

it("writes it all again when less than three tenths stay", () => {
  // 3 letters of 10 stay, then 2 of 10.
  expect(changed("abc defghij", "abc x")).toBe("abc [-defghij-]{+x+}");
  expect(changed("ab cdefghij", "ab x")).toBe("[-ab cdefghij-]{+ab x+}");
  expect(changed("spin", "beam")).toBe("[-spin-]{+beam+}");
});

it("gives both texts back whatever they are, long ones too", () => {
  let seed = 7;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const some =
    "the| |\n| the |gap|能带|带隙|的|，|. |\\cite{a}|\\cite{b,c}|\\emph{|}|{|\\|$|😀|[|]|é|  ".split(
      "|",
    );
  const text = (length: number) =>
    Array.from({ length }, () => some[Math.floor(random() * some.length)]).join(
      "",
    );
  const check = (before: string, after: string) => {
    const runs = wordRuns(before, after),
      all = (without: WordRun["kind"]) =>
        runs
          .filter(({ kind }) => kind !== without)
          .map((run) => run.text)
          .join("");
    expect(all("insert")).toBe(before);
    expect(all("delete")).toBe(after);
    expect(runs.every((run) => run.text)).toBe(true);
  };
  for (let i = 0; i < 400; i++)
    check(text(Math.floor(random() * 30)), text(Math.floor(random() * 30)));
  // Past what is compared word with word.
  check(text(3000), text(3000));
  const words = Array.from({ length: 3000 }, (_, i) => `w${i}`),
    edited = words.map((word, i) => (i % 100 === 50 ? "new" : word)),
    runs = wordRuns(words.join(" "), edited.join(" "));
  expect(runs.filter(({ kind }) => kind === "delete")).toHaveLength(30);
  check(words.join(" "), edited.join(" "));
});

it("works a note out once, and nothing for one without a proposal", () => {
  const note = { quote: "the gap", replacement: "a gap" };
  expect(proposedRuns(note)).toBe(proposedRuns(note));
  expect(proposedRuns({ quote: "the gap", replacement: null })).toBeNull();
});

it("begins a line of the list near the first change", () => {
  const before =
    "The gap of the ribbon is set by its edge, and it is open for every width.";
  const line = (after: string, most = 300) =>
    marked(excerpt(wordRuns(before, after), 12, most));
  expect(line(before.replace("open", "closed"))).toBe(
    "…and it is [-open-]{+closed+} for every width.",
  );
  expect(line(before.replace("The", "This"), 12)).toBe("[-The-]{+This+} gap ");
  expect(line(before)).toBe(before);
});
