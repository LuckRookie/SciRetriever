import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { TRANSLATED_PAGE_RULE_VERSION } from "@sciretriever/contracts";
import { resolveMupdfRuntime } from "../src/proofread/mupdf.js";
import type { TranslatedPageSourceBlock } from "../src/translation/translated-page-layout.js";
import {
  buildTranslatedPageArtifacts,
  computeTranslatedPageKey,
} from "../src/translation/translated-page.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * A scanned page with an OCR layer (ADR 0083 §4.1, 2026-12-16): the words are
 * painted by an image (here a grey box) and the same words sit in the PDF as
 * invisible text (render mode 3). Deleting that text changes nothing on the
 * page, so the translated page must show the original, not lay Chinese over
 * the still-visible English.
 */
it("treats a page whose only text is an invisible OCR layer as having no text layer", async () => {
  const runtime = await resolveMupdfRuntime();
  if (!runtime) throw new Error("bundled MuPDF runtime not found");
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-ocr-"));
  dirs.push(dir);
  const pdfPath = join(dir, "scan.pdf");
  const script = [
    "var doc = new PDFDocument();",
    'var font = doc.addSimpleFont(new Font("Helvetica"));',
    "var resources = doc.addObject({ Font: { F1: font } });",
    "var content = [",
    '  "q 0.9 0.9 0.9 rg 60 560 492 180 re f Q",',
    '  "BT 3 Tr /F1 11 Tf",',
    '  "1 0 0 1 72 700 Tm (Diamond vapor growth is stimulating a still increasing number) Tj",',
    '  "1 0 0 1 72 685 Tm (of research activities in thin film science and technology.) Tj",',
    '  "ET"',
    '].join("\\n");',
    "doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));",
    'doc.save(scriptArgs[0], "compress");',
  ].join("\n");
  const scriptPath = join(dir, "mk.js");
  await writeFile(scriptPath, script, "utf8");
  await new Promise<void>((resolve, reject) =>
    execFile(runtime.executable, ["run", scriptPath, pdfPath], (err) =>
      err ? reject(err) : resolve(),
    ),
  );

  const block: TranslatedPageSourceBlock = {
    leaf_id: "leaf-ocr-1",
    type: "text",
    role: "body",
    region: [100, 100, 900, 300],
    source:
      "Diamond vapor growth is stimulating a still increasing number of research activities in thin film science and technology.",
    translated: true,
  };
  const result = await buildTranslatedPageArtifacts({
    key: computeTranslatedPageKey(
      sha("ocr-pdf"),
      sha("ocr-trans"),
      TRANSLATED_PAGE_RULE_VERSION,
    ),
    pdfPath,
    outPdfPath: join(dir, "clean.pdf"),
    blocksByPage: new Map([[0, [block]]]),
    runtime,
  });

  const page = result.layout.pages[0]!;
  expect(page.status).toBe("no-text-layer");
  expect(page.reason).toBe("invisible-text-layer");
  expect(page.groups).toEqual([]);
  expect(page.unplaced).toEqual(["leaf-ocr-1"]);
});
