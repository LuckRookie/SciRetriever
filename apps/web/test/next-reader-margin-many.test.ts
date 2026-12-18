import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * Many long notes on neighbouring paragraphs (reading-experience 2.5): the
 * margin folds the ones pushed far from their line, and the reader opens
 * without the page failing (2026-12-18: 28 notes on one paper looped the
 * margin's layout until React gave up).
 */
const NOTE =
  "【重要结论】在相同深度和调用次数限制下，高层算法可为更多目标找到路线；路线更短，因为保护基与官能团互变被推迟到后续细化。";

it.each([
  ["a plain paper", false],
  ["an annotated copy", true],
] as const)(
  "opens %s with 28 long notes on neighbouring paragraphs, every note shown (spec 2.5)",
  async (_name, layers) => {
    const w = await nextWorkspace({
      ready: "body",
      layers,
      setup: async (env) =>
        env.setText(
          Array.from(
            { length: 60 },
            (_, i) =>
              `Paragraph ${i}: a reported measurement with conditions and evidence.\n\n`,
          ).join(""),
        ),
    });
    try {
      const page = w.page,
        paper = w.env.parseRequest.literature_id;
      const db = new DatabaseSync(join(w.env.home, "catalog.sqlite"), {
        readOnly: true,
      });
      let version: string;
      try {
        version = (
          db
            .prepare(
              "SELECT document_version_id FROM document_versions WHERE literature_id=? ORDER BY created_at DESC LIMIT 1",
            )
            .get(paper) as { document_version_id: string }
        ).document_version_id;
      } finally {
        db.close();
      }
      const segments = await w.env.app.documentRead.segments({
        document_version_id: version,
        section_id: null,
        limit: 100,
        cursor: null,
      });
      const texts = segments.segments
        .filter((s) => s.kind === "text")
        .slice(2, 30);
      expect(texts).toHaveLength(28);
      for (const [n, s] of texts.entries())
        await w.env.app.marks.manage({
          operation: "create",
          request: {
            literature_id: paper,
            kind: "highlight",
            color: (["yellow", "blue", "green", "red", "purple"] as const)[
              n % 5
            ]!,
            quote: `Paragraph ${n + 2}: a reported measurement with conditions and evidence.`,
            note: `${n + 1}. ${NOTE}`,
            document: {
              document_version_id: version,
              start_utf8: s.start_utf8,
              end_utf8: s.end_utf8,
            },
          },
        });
      const broken: string[] = [];
      page.on("console", (m) => {
        if (
          /failed to render|React error #185|Maximum update depth/u.test(
            m.text(),
          )
        )
          broken.push(m.text());
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
      await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
      const shown = ".reader-view:not([hidden])[data-view='doc']";
      // Every note stands somewhere: beside its line or below its paragraph.
      await expect
        .poll(() =>
          page
            .locator(
              `${shown} .reading-margin-notes .reading-margin-note, ${shown} .reading-margin-note-below .reading-margin-note`,
            )
            .count(),
        )
        .toBe(28);
      expect(broken).toEqual([]);
      expect(await page.locator(".page-recovery").count()).toBe(0);
      // The margin's notes keep their reading order and never overlap.
      const tops = await page.evaluate(
        (shown) =>
          [
            ...document.querySelectorAll<HTMLElement>(
              `${shown} .reading-margin-notes .reading-margin-note-place`,
            ),
          ].map((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom };
          }),
        shown,
      );
      for (let i = 1; i < tops.length; i++)
        expect(tops[i]!.top).toBeGreaterThanOrEqual(tops[i - 1]!.bottom);
    } finally {
      await w.close();
    }
  },
  120000,
);
