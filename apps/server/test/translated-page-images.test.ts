import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { resolveMupdfRuntime } from "../src/proofread/mupdf.js";
import {
  planPageLayout,
  type TranslatedPageSourceBlock,
} from "../src/translation/translated-page-layout.js";
import { extractPdfGeometry } from "../src/translation/translated-page-mupdf.js";

const LEFT = [
    "inside the contours and the variation of the continuum",
    "peaks with wavelength. Indeed, focusing on these regions,",
    "the less extincted parts correspond to the location of the",
    "peak in the blue wavelengths, while the more reddened",
    "zones coincide with the nucleus.",
  ],
  RIGHT = [
    "have values ranging between minus and plus three hundred",
    "kilometres per second. We point out the presence of a region",
    "in all the maps with high redshifted velocities, in the centre",
    "of the field of view, and the difference between ionized and",
    "molecular species is evident there.",
  ];
const shown = (x: number, column: readonly string[]) =>
  column.map((line, i) => `1 0 0 1 ${x} ${520 - 11 * i} Tm (${line}) Tj`);
const block = (
  leaf_id: string,
  region: readonly [number, number, number, number],
  column: readonly string[],
): TranslatedPageSourceBlock => ({
  leaf_id,
  type: "text",
  role: "",
  region,
  source: column.join(" "),
  translated: true,
});

// The whole image reaches over both columns and their text; what shows of it
// is a figure at the top of the left column (spec 9.10).
it("keeps two columns apart beside a figure that is the clipped part of a larger image", async () => {
  const runtime = (await resolveMupdfRuntime())!,
    dir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-clip-"));
  try {
    const content = [
      "q 40 560 250 170 re W n",
      // A clip of text inside, ended before the image.
      "q BT /F1 10 Tf 7 Tr 1 0 0 1 60 700 Tm (clip) Tj ET Q",
      "520 0 0 480 -215 450 cm",
      "BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 80> EI Q",
      "BT /F1 10 Tf 1.5 Tw",
      ...shown(48, LEFT),
      ...shown(303, RIGHT),
      "ET",
    ];
    await writeFile(
      join(dir, "make.js"),
      [
        "var doc = new PDFDocument();",
        'var font = doc.addSimpleFont(new Font("Times-Roman"));',
        "var resources = doc.addObject({ Font: { F1: font } });",
        `var content = ${JSON.stringify(content)}.join("\\n");`,
        "doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));",
        'doc.save(scriptArgs[0], "compress");',
      ].join("\n"),
    );
    const pdf = join(dir, "page.pdf");
    await promisify(execFile)(runtime.executable, [
      "run",
      join(dir, "make.js"),
      pdf,
    ]);
    const page = (await extractPdfGeometry(pdf, runtime)).pages[0]!;
    expect(page.images).toEqual([[40, 62, 290, 232]]);
    const plan = planPageLayout(page, [
      block("left", [78, 333, 478, 405], LEFT),
      block("right", [495, 333, 920, 405], RIGHT),
    ]);
    expect(plan.unplaced).toEqual([]);
    expect(
      plan.groups.map((g) => g.items.map((i) => [i.leaf_id, i.lines.length])),
    ).toEqual([[["left", 5]], [["right", 5]]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 0);
