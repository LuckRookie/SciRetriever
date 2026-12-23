import {
  FIXTURE_DOI,
  FIXTURE_TITLE,
} from "../../server/src/workbench/synthetic-fixture.js";

/**
 * Pages whose shown frame is not their PDF user space: turned by /Rotate,
 * enlarged by /UserUnit, cut by a CropBox away from the origin. Two lines of
 * digits (Helvetica: 0.556 em each) stand at the same place of every shown
 * page, so where a mark on them must lie is known without reading the file.
 */
interface TurnedPage {
  readonly name: string;
  readonly rotate: 0 | 90 | 180 | 270;
  readonly unit: number;
  readonly crop?: readonly [number, number, number, number];
  /** The words run down the shown page, as on a page turned on its side. */
  readonly sideways?: boolean;
}
export const TURNED_PAGES: readonly TurnedPage[] = [
  { name: "plain", rotate: 0, unit: 1 },
  { name: "rotate-90", rotate: 90, unit: 1 },
  { name: "rotate-180", rotate: 180, unit: 1 },
  { name: "rotate-270", rotate: 270, unit: 1 },
  { name: "user-unit-2", rotate: 0, unit: 2 },
  { name: "crop-box", rotate: 0, unit: 1, crop: [50, 60, 562, 732] },
  { name: "rotate-90-sideways", rotate: 90, unit: 1, sideways: true },
  { name: "all", rotate: 90, unit: 1.5, crop: [50, 60, 562, 732] },
];
export const LINES = ["2718281828459045", "1414213562373095"] as const;
const SIZE = 14,
  LEFT = 60,
  BASE = 200,
  LEADING = 16;
/** Both lines on the shown page, in points, before /UserUnit: [x, y, width, height]. */
export function linesOnPage(page: TurnedPage) {
  const width = LINES[0].length * 0.556 * SIZE;
  return LINES.map((_, i) => {
    const base = BASE + i * LEADING;
    // The digits' own height: from the baseline up 0.7 em.
    const box = page.sideways
      ? [792 - base, LEFT, 0.7 * SIZE, width]
      : [LEFT, base - 0.7 * SIZE, width, 0.7 * SIZE];
    return box.map((n) => n * page.unit);
  });
}
/** The shown page's width in points, /UserUnit included. */
export function shownWidth({ crop, rotate, unit }: TurnedPage) {
  const [x1, y1, x2, y2] = crop ?? [0, 0, 612, 792];
  return (rotate % 180 ? y2 - y1 : x2 - x1) * unit;
}
function content(page: TurnedPage) {
  const [x1, y1, x2, y2] = page.crop ?? [0, 0, 612, 792];
  /** The text matrix at a point of the shown page, words running along it. */
  const at = (x: number, y: number) => {
    // Sideways: written as on a page that is not turned.
    if (page.sideways) return `1 0 0 1 ${x} ${792 - y} Tm`;
    if (page.rotate === 90) return `0 1 -1 0 ${x1 + y} ${y1 + x} Tm`;
    if (page.rotate === 180) return `-1 0 0 -1 ${x2 - x} ${y1 + y} Tm`;
    if (page.rotate === 270) return `0 -1 1 0 ${x2 - y} ${y2 - x} Tm`;
    return `1 0 0 1 ${x1 + x} ${y2 - y} Tm`;
  };
  const words = [
    ...(page === TURNED_PAGES[0]
      ? [
          [LEFT, 60, FIXTURE_TITLE],
          [LEFT, 84, `DOI: ${FIXTURE_DOI}`],
          [LEFT, 108, "Version: published"],
        ]
      : []),
    ...LINES.map((line, i) => [LEFT, BASE + i * LEADING, line]),
  ] as [number, number, string][];
  return `BT /F1 ${SIZE} Tf ${words.map(([x, y, s]) => `${at(x, y)} (${s}) Tj`).join(" ")} ET`;
}
/** A valid PDF of `TURNED_PAGES`, the fixture paper's identity on page 1. */
export function turnedPagesPdf(): Uint8Array {
  const first = 4,
    kids = TURNED_PAGES.map((_, i) => `${first + i * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${TURNED_PAGES.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...TURNED_PAGES.flatMap((page, i) => {
      const stream = content(page);
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${page.crop ? ` /CropBox [${page.crop.join(" ")}]` : ""} /Rotate ${page.rotate} /UserUnit ${page.unit} /Resources << /Font << /F1 3 0 R >> >> /Contents ${first + i * 2 + 1} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];
  let body = "%PDF-1.6\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "latin1"));
}
