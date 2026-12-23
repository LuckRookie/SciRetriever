import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReadingMark } from "@sciretriever/contracts";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createQueryApplication } from "../../server/src/bootstrap/application.js";
import { annotate } from "../../server/src/mcp/annotate/annotate.js";
import { LOCAL_KEY } from "../../server/src/mcp/key-tier.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";

/**
 * The same words marked on the PDF by a person and by an Agent (`annotate`):
 * the two may not look as if they came from different hands.
 */
const SHOTS = process.env.SCIRETRIEVER_AGENT_MARK_SHOTS;
const text = (x: number, y: number, lines: readonly string[], more = "") =>
  `BT /F1 11 Tf ${x} ${y} Td 14 TL ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET ${more}`;
const SINGLE = text(
  60,
  740,
  [
    "The clean surface relaxes into symmetric dimers with a bond",
    "length of 1.37 nm at 300 K, and the layer was recon-",
    "structed at 420 C before the measurement.",
  ],
  "BT /F1 11 Tf 60 640 Td (Rate 10) Tj 5 Ts /F1 7 Tf (3) Tj 0 Ts /F1 11 Tf ( per second in the \\256lm.) Tj ET BT /F2 10 Tf 60 610 Td (Serif words are set in another size and font.) Tj ET",
);
const PAGES: readonly (readonly [content: string, entries: string])[] = [
  [SINGLE, ""],
  [
    text(50, 740, [
      "Left column begins here and",
      "goes on for some lines until",
      "it stops at the bottom.",
    ]) +
      text(320, 740, [
        "Right column starts beside it",
        "and says other things about",
        "films of nickel.",
      ]),
    "",
  ],
  [SINGLE, "/Rotate 90 /CropBox [40 600 500 800]"],
];
/** Page, words as they are printed, and a name for the pictures. */
const WORDS = [
  [
    1,
    "bond length of 1.37 nm at 300 K, and the layer was recon- structed",
    "single",
  ],
  [1, "Rate 103 per second in the film", "script"],
  [1, "words are set in another size", "serif"],
  [2, "goes on for some lines until it stops", "columns"],
  [3, "dimers with a bond length of 1.37 nm", "rotated"],
] as const;

function pdf(): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${PAGES.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${PAGES.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...PAGES.flatMap(([content, entries], i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ${entries} /Resources << /Font << /F1 3 0 R /F2 << /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >> >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  return Buffer.from(
    `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
  );
}
/** Selects words on a drawn page as a pointer does, whatever pieces it is in. */
const select = (page: Page, n: number, words: string) =>
  page.evaluate(
    ([n, words]) => {
      const layer = document.querySelector(
          `.reading-pdf-page[data-pdf-page="${n}"] .textLayer`,
        )!,
        walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT),
        at: [Text, number][] = [];
      let signs = "";
      for (let t = walker.nextNode() as Text | null; t; ) {
        for (let i = 0; i < t.data.length; i++)
          for (const c of t.data[i]!.normalize("NFKC").trim()) {
            signs += c;
            at.push([t, i]);
          }
        t = walker.nextNode() as Text | null;
      }
      const wanted = String(words).replace(/\s/gu, ""),
        from = signs.indexOf(wanted);
      if (from < 0) throw new Error(`not on the page: ${words} in ${signs}`);
      const range = document.createRange(),
        [a, start] = at[from]!,
        [b, end] = at[from + wanted.length - 1]!;
      range.setStart(a, start);
      range.setEnd(b, end + 1);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      for (const [t, type] of [
        [a, "pointerdown"],
        [b, "pointerup"],
      ] as const)
        t.parentElement!.dispatchEvent(
          new PointerEvent(type, { bubbles: true }),
        );
    },
    [n, words] as const,
  );

it("marks the words of a PDF where a person's own mark would lie", async () => {
  const w = await nextWorkspace({
    ready: "body",
    layers: false,
    setup: async (env) => {
      await env.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: pdf(),
      });
    },
  });
  const app = w.env.app,
    query = await createQueryApplication(w.env.home);
  try {
    const { page } = w,
      marks = async () =>
        (
          (await app.marks.query({
            operation: "list",
            request: { literature_id: missingId },
          })) as { items: readonly ReadingMark[] }
        ).items,
      drop = async (mark_id: string) => {
        await app.marks.manage({ operation: "delete", request: { mark_id } });
      },
      shown = async (n: number) => {
        await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
        await page
          .locator(`.reading-pdf-page[data-pdf-page="${n}"]`)
          .scrollIntoViewIfNeeded();
        await page
          .locator(
            `.reading-pdf-page[data-pdf-page="${n}"][data-rendered="true"] .textLayer span`,
          )
          .first()
          .waitFor();
      },
      picture = async (n: number) => {
        const sheet = page.locator(`.reading-pdf-page[data-pdf-page="${n}"]`);
        await sheet.locator(".mark-highlight").first().waitFor();
        await page.evaluate(() => getSelection()!.removeAllRanges());
        await page.waitForTimeout(700);
        return sheet.screenshot();
      };
    await page.setViewportSize({ width: 1600, height: 1300 });
    for (const [n, words, name] of WORDS) {
      await shown(n);
      await select(page, n, words);
      await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
      await page.keyboard.press("2");
      await expect.poll(async () => (await marks()).length).toBe(1);
      const [own] = await marks(),
        before = SHOTS ? await picture(n) : null;
      await drop(own!.mark_id);

      const ask = async (named: Record<string, string>) =>
          (
            await annotate(
              query,
              { paper: missingId, ...named },
              AbortSignal.timeout(60_000),
              {
                maintenance: true,
                key: LOCAL_KEY,
                application: async () => app,
              },
            )
          ).content
            .map((c) => ("text" in c ? c.text : ""))
            .join("\n"),
        first = await ask({ words }),
        // Pages 1 and 3 say the same: the answer has the place to choose.
        choice = new RegExp(`\\[(p${n}\\.[^\\]]+)\\]`, "u").exec(first)?.[1];
      expect(choice ? await ask({ place: choice }) : first).toContain("划好了");
      const [made] = await marks();
      const [theirs, its] = [own!.pdf!.rects, made!.pdf!.rects];
      if (SHOTS) console.log(name, JSON.stringify([theirs, its]));
      // The Web page does not turn its text layer with a page that is turned,
      // so a person's own selection there lies beside the words.
      const compared = name === "rotated" ? [] : its;
      if (compared.length) expect.soft(its.length, name).toBe(theirs.length);
      // In points: less than anyone sees on the page.
      compared.forEach((rect, line) =>
        rect.forEach((side, k) =>
          expect
            .soft(Math.abs(side - theirs[line]![k]!), `${name} ${line} ${k}`)
            .toBeLessThan(1),
        ),
      );
      if (before) {
        await shown(n);
        const after = await picture(n),
          image = (bytes: Buffer) =>
            `<img style="display:block;width:900px;height:460px;object-fit:cover;object-position:top" src="data:image/png;base64,${bytes.toString("base64")}">`,
          sheet = await page.context().browser()!.newPage();
        await sheet.setContent(
          `<body style="font:14px sans-serif;margin:12px;width:max-content">selected by a person${image(before)}<br>annotate${image(after)}`,
        );
        await mkdir(SHOTS!, { recursive: true });
        await writeFile(
          join(SHOTS!, `${name}.png`),
          await sheet.locator("body").screenshot(),
        );
        await sheet.close();
      }
      await drop(made!.mark_id);
    }
    expect(w.errors).toEqual([]);
  } finally {
    await query.close();
    await w.close();
  }
}, 240_000);
