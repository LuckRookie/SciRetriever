import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TRANSLATED_PAGE_CACHE_LIMIT,
  TRANSLATED_PAGE_RULE_VERSION,
  parseTranslatedPageLayoutPage,
  type DocumentTranslationFile,
  type TranslatedPageLayout,
} from "@sciretriever/contracts";
import {
  resolveMupdfRuntime,
  type MupdfRuntime,
} from "../src/proofread/mupdf.js";
import {
  planPageLayout,
  redactionBoxBelongsToLeaf,
  splitLeafClusterTranslation,
  type TranslatedPageSourceBlock,
} from "../src/translation/translated-page-layout.js";
import {
  extractPdfGeometry,
  type ExtractedPdfPage,
} from "../src/translation/translated-page-mupdf.js";
import {
  TranslatedPageCache,
  TranslatedPageService,
  TranslatedPageUnavailableError,
  buildTranslatedPageArtifacts,
  computeTranslatedPageKey,
  mapBlocksByPage,
} from "../src/translation/translated-page.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { WorkbenchSession } from "../src/workbench/session.js";
import {
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runMutool(
  runtime: MupdfRuntime,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      runtime.executable,
      args,
      { encoding: "utf8", timeout: 30_000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message, { cause: err }));
        else resolve(stdout);
      },
    );
  });
}

/**
 * Create a 3-page synthetic PDF via bundled MuPDF:
 * - Page 1 (index 0): 2-line paragraph + display equation right below + 3-item list.
 * - Page 2 (index 1): Scanned-like page with only a vector box (no text layer).
 * - Page 3 (index 2): Tight body line adjacent to an equation line below it.
 */
async function createSyntheticTestPdf(
  runtime: MupdfRuntime,
  outPdfPath: string,
): Promise<void> {
  const dir = await makeTempDir("sciretriever-tpage-mkpdf-");
  const scriptPath = join(dir, "mkpdf.js");
  // PDF coordinates have origin at bottom-left (y increases upward), page 612 x 792.
  const script = `
var outPath = scriptArgs[0];
var doc = new PDFDocument();
var fontObj = doc.addSimpleFont(new Font("Helvetica"));
var fontBold = doc.addSimpleFont(new Font("Helvetica-Bold"));
var resources = doc.addObject({ Font: { F1: fontObj, F2: fontBold } });

function addPage(content) {
  var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
  doc.insertPage(-1, page);
}

// Page 1: Paragraph + display equation + 3-item list sharing one region
var p1 = [
  "BT /F1 11 Tf",
  "1 0 0 1 72 700 Tm (The quick brown fox jumps over the lazy dog in a laboratory test.) Tj",
  "1 0 0 1 72 685 Tm (Adaptive transport improves free energy estimation across states.) Tj",
  // Display equation right below the paragraph
  "1 0 0 1 200 662 Tm (E = mc^2 + alpha * beta) Tj",
  // 3-item bullet list below the equation
  "1 0 0 1 72 630 Tm (- First item explains the convergence bound clearly.) Tj",
  "1 0 0 1 72 614 Tm (- Second item describes the adaptive schedule in detail.) Tj",
  "1 0 0 1 72 598 Tm (- Third item summarizes the final variance reduction.) Tj",
  "ET"
].join("\\n");
addPage(p1);

// Page 2: Image/drawing-only page with zero text glyphs
var p2 = [
  "q 0.85 0.85 0.85 rg 72 400 468 300 re f Q"
].join("\\n");
addPage(p2);

// Page 3: Body line very close above an equation line (only ~1.2pt gap)
var p3 = [
  "BT /F1 11 Tf",
  "1 0 0 1 72 700 Tm (Consider the following closely spaced identity:) Tj",
  "1 0 0 1 120 688.5 Tm (Z = integral exp(-beta H(x)) dx) Tj",
  "ET"
].join("\\n");
addPage(p3);

doc.save(outPath, "compress");
`;
  await writeFile(scriptPath, script, "utf8");
  await runMutool(runtime, ["run", scriptPath, outPdfPath]);
}

function shaHex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

describe("translated-page (ADR 0083, spec 9.10)", () => {
  it("matches paragraph + 3-item shared-region list, preserves equation, marks scanned page no-text-layer, and narrows tight redaction rect", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-e2e-");
    const pdfPath = join(dir, "synthetic.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    await createSyntheticTestPdf(runtime, pdfPath);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-para-1",
            type: "text",
            role: "body",
            region: [100, 100, 900, 160],
            source:
              "The quick brown fox jumps over the lazy dog in a laboratory test. Adaptive transport improves free energy estimation across states.",
            translated: true,
          },
          {
            leaf_id: "leaf-eq-1",
            type: "interline_equation",
            role: "body",
            region: [300, 155, 700, 180],
            source: "$$E = mc^2 + \\alpha \\cdot \\beta$$",
            translated: false,
          },
          // Three list items sharing the exact same MinerU region box
          {
            leaf_id: "leaf-list-1",
            type: "list",
            role: "body",
            region: [100, 190, 900, 270],
            source: "- First item explains the convergence bound clearly.",
            translated: true,
          },
          {
            leaf_id: "leaf-list-2",
            type: "list",
            role: "body",
            region: [100, 190, 900, 270],
            source: "- Second item describes the adaptive schedule in detail.",
            translated: true,
          },
          {
            leaf_id: "leaf-list-3",
            type: "list",
            role: "body",
            region: [100, 190, 900, 270],
            source: "- Third item summarizes the final variance reduction.",
            translated: true,
          },
        ],
      ],
      [
        1,
        [
          {
            leaf_id: "leaf-scan-1",
            type: "text",
            role: "body",
            region: [100, 100, 900, 300],
            source: "Scanned page text from OCR.",
            translated: true,
          },
        ],
      ],
      [
        2,
        [
          {
            leaf_id: "leaf-tight-1",
            type: "text",
            role: "body",
            region: [100, 100, 900, 130],
            source: "Consider the following closely spaced identity:",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("pdf-1"),
      shaHex("trans-1"),
      TRANSLATED_PAGE_RULE_VERSION,
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    expect(result.layout.key).toBe(key);
    expect(result.layout.rule_version).toBe(TRANSLATED_PAGE_RULE_VERSION);
    expect(result.layout.pages).toHaveLength(3);

    // Page 1 assertions
    const page1 = result.layout.pages[0]!;
    const report1 = result.reports[0]!;
    expect(page1.page).toBe(1);
    expect(page1.status).toBe("ok");
    expect(page1.reason).toBeNull();
    expect(page1.unplaced).toEqual([]);
    expect(report1.residue).toBe(0);
    expect(report1.lost).toBe(0);

    // Paragraph and 3 list items should be split into 2 groups separated by the equation.
    expect(page1.groups).toHaveLength(2);
    expect(page1.groups[0]!.items.map((it) => it.leaf_id)).toEqual([
      "leaf-para-1",
    ]);
    expect(page1.groups[0]!.items[0]!.lines).toHaveLength(2);
    expect(page1.groups[1]!.items.map((it) => it.leaf_id)).toEqual([
      "leaf-list-1",
      "leaf-list-2",
      "leaf-list-3",
    ]);
    // Each list item owns its own distinct visual line (no overlap).
    const listY0s = page1.groups[1]!.items.map((it) => it.lines[0]![1]);
    expect(listY0s[0]!).toBeLessThan(listY0s[1]!);
    expect(listY0s[1]!).toBeLessThan(listY0s[2]!);

    // Re-extract clean.pdf: translated text removed, equation preserved!
    const cleanExtracted = await extractPdfGeometry(cleanPdfPath, runtime);
    expect(cleanExtracted.page_count).toBe(3);
    const cleanP1Text = cleanExtracted.pages[0]!.lines.map((l) => l.text).join(
      " ",
    );
    expect(cleanP1Text).toContain("E = mc^2 + alpha * beta");
    expect(cleanP1Text).not.toContain("quick brown fox");
    expect(cleanP1Text).not.toContain("First item");
    expect(cleanP1Text).not.toContain("Second item");
    expect(cleanP1Text).not.toContain("Third item");

    // Page 2 assertions: scanned/image-only page -> no-text-layer
    const page2 = result.layout.pages[1]!;
    expect(page2.page).toBe(2);
    expect(page2.status).toBe("no-text-layer");
    expect(page2.groups).toEqual([]);
    expect(page2.unplaced).toEqual(["leaf-scan-1"]);

    // Page 3 assertions: tightly spaced line above equation redacted cleanly
    const page3 = result.layout.pages[2]!;
    const report3 = result.reports[2]!;
    expect(page3.page).toBe(3);
    expect(page3.status).toBe("ok");
    expect(report3.residue).toBe(0);
    expect(report3.lost).toBe(0);
    const cleanP3Text = cleanExtracted.pages[2]!.lines.map((l) => l.text).join(
      " ",
    );
    expect(cleanP3Text).toContain("Z = integral exp(-beta H(x)) dx");
    expect(cleanP3Text).not.toContain("Consider the following");
  });

  it("narrows redaction rect to maintain >= 0.25pt clearance from adjacent equation characters", () => {
    const makeChar = (
      c: string,
      box: readonly [number, number, number, number],
      math = false,
    ) => ({
      c,
      box,
      ox: box[0],
      oy: box[3],
      size: 10,
      font: math ? "CMMI10" : "Helvetica",
      bold: false,
      italic: false,
      color: "#000000",
      math,
    });

    const page: ExtractedPdfPage = {
      page_index: 0,
      bounds: [0, 0, 612, 792],
      width: 612,
      height: 792,
      total_non_space_chars: 18,
      rules: [],
      images: [],
      lines: [
        {
          bbox: [72, 100, 260, 112],
          tight: [72, 100, 260, 112],
          text: "Body line above",
          chars: [..."Body line above"].map((c, idx) =>
            makeChar(c, [72 + idx * 10, 100, 81 + idx * 10, 112]),
          ),
          non_space_count: 13,
          avg_size: 10,
          bold_ratio: 0,
          italic_ratio: 0,
          math_ratio: 0,
          dom_color: "#000000",
        },
        {
          // Tall equation symbol whose top (111.9) slightly touches the body line's bottom (112.0)
          bbox: [120, 111.9, 170, 126],
          tight: [120, 111.9, 170, 126],
          text: "sum x",
          chars: [
            makeChar("∑", [120, 111.9, 132, 126], true),
            makeChar("x", [136, 115, 144, 124], true),
          ],
          non_space_count: 2,
          avg_size: 12,
          bold_ratio: 0,
          italic_ratio: 0,
          math_ratio: 1,
          dom_color: "#000000",
        },
      ],
    };

    const plan = planPageLayout(page, [
      {
        leaf_id: "leaf-body",
        type: "text",
        role: "body",
        region: [100, 120, 500, 150],
        source: "Body line above",
        translated: true,
      },
    ]);

    expect(plan.unplaced).toEqual([]);
    expect(plan.redact_rects.length).toBeGreaterThan(0);
    // Every redact rect horizontally overlapping the equation symbol [120, 132]
    // must stop at least 0.25pt above 111.9 (<= 111.65).
    for (const r of plan.redact_rects) {
      if (r[2] > 120 - 0.25 && r[0] < 132 + 0.25) {
        expect(r[3]).toBeLessThanOrEqual(111.65);
      }
    }
  });

  it("deduplicates concurrent requests for the same key (single-flight)", async () => {
    const cacheDir = await makeTempDir("sciretriever-tpage-sf-");
    let generateCalls = 0;

    const pdfSha = shaHex("same-pdf");
    const transSha = shaHex("same-trans");
    const service = new TranslatedPageService({
      cacheDir,
      language: "zh-Hans",
      resolveRuntime: async () => ({ executable: "fake", version: "1.28.6" }),
      resolveMaterial: async () => ({
        primary_pdf_sha256: pdfSha,
        translation_sha256: transSha,
        loadInputs: async () => ({
          pdfBytes: new Uint8Array(),
          blocksByPage: new Map(),
        }),
      }),
      generate: async ({ key, cache }) => {
        generateCalls++;
        await new Promise((r) => setTimeout(r, 60));
        const layout: TranslatedPageLayout = {
          key,
          rule_version: TRANSLATED_PAGE_RULE_VERSION,
          pages: [
            {
              page: 1,
              status: "ok",
              reason: null,
              size: [612, 792],
              body_font_size: 10,
              groups: [],
              unplaced: [],
            },
          ],
        };
        const dummyPdf = join(cacheDir, "dummy.pdf");
        await writeFile(dummyPdf, "%PDF-1.4\n%%EOF\n");
        await cache.write(key, layout, dummyPdf);
        return layout;
      },
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, () => service.layout("doc-v1", "zh-Hans")),
    );

    expect(generateCalls).toBe(1);
    const expectedKey = computeTranslatedPageKey(pdfSha, transSha);
    for (const r of results) expect(r.key).toBe(expectedKey);

    // Subsequent call reads directly from disk cache without regenerating.
    const cached = await service.layout("doc-v1", "zh-Hans");
    expect(cached.key).toBe(expectedKey);
    expect(generateCalls).toBe(1);
  });

  it("evicts the least-recently-used entry when cache exceeds 50 documents", async () => {
    const cacheDir = await makeTempDir("sciretriever-tpage-lru-");
    const cache = new TranslatedPageCache(
      cacheDir,
      TRANSLATED_PAGE_CACHE_LIMIT,
    );
    const dummyPdf = join(cacheDir, "source.pdf");
    await writeFile(dummyPdf, "%PDF-1.4\n%%EOF\n");

    const keys = Array.from(
      { length: TRANSLATED_PAGE_CACHE_LIMIT + 1 },
      (_, i) => shaHex(`doc-${i}`),
    );
    const makeLayout = (key: string): TranslatedPageLayout => ({
      key,
      rule_version: TRANSLATED_PAGE_RULE_VERSION,
      pages: [
        {
          page: 1,
          status: "ok",
          reason: null,
          size: [612, 792],
          body_font_size: 10,
          groups: [],
          unplaced: [],
        },
      ],
    });

    // Populate 50 entries with distinct ascending timestamps.
    const baseSec = Math.floor(Date.now() / 1000) - 500;
    for (let i = 0; i < TRANSLATED_PAGE_CACHE_LIMIT; i++) {
      const k = keys[i]!;
      await cache.write(k, makeLayout(k), dummyPdf);
      const t = new Date((baseSec + i) * 1000);
      await utimes(join(cacheDir, k), t, t);
    }

    // Touch keys[0] via readLayout so keys[1] becomes the least-recently-used entry.
    const hit0 = await cache.readLayout(keys[0]!);
    expect(hit0?.key).toBe(keys[0]);

    // Write the 51st entry -> should evict keys[1] and retain keys[0] and keys[50].
    const lastKey = keys[TRANSLATED_PAGE_CACHE_LIMIT]!;
    await cache.write(lastKey, makeLayout(lastKey), dummyPdf);

    const remaining = (await readdir(cacheDir)).filter((n) =>
      /^[0-9a-f]{64}$/u.test(n),
    );
    expect(remaining).toHaveLength(TRANSLATED_PAGE_CACHE_LIMIT);
    expect(remaining).not.toContain(keys[1]);
    expect(remaining).toContain(keys[0]);
    expect(remaining).toContain(lastKey);
  });

  it("serves layout and clean-pdf HTTP routes with ETag, 304, auth and error codes", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const home = await makeTempDir("sciretriever-tpage-http-");
    const pdfPath = join(home, "synthetic.pdf");
    await createSyntheticTestPdf(runtime, pdfPath);
    const pdfBytes = await readFile(pdfPath);
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");
    const transSha = shaHex("http-trans");

    const translatedPage = new TranslatedPageService({
      cacheDir: join(home, ".sciretriever", "cache", "translated-page"),
      language: "zh-Hans",
      resolveMaterial: async (docVersionId) => {
        if (docVersionId !== "doc-ver-1") {
          throw new TranslatedPageUnavailableError("translation-missing");
        }
        return {
          primary_pdf_sha256: pdfSha,
          translation_sha256: transSha,
          loadInputs: async () => ({
            pdfBytes,
            blocksByPage: new Map([
              [
                0,
                [
                  {
                    leaf_id: "leaf-para-1",
                    type: "text",
                    role: "body",
                    region: [100, 100, 900, 160],
                    source:
                      "The quick brown fox jumps over the lazy dog in a laboratory test. Adaptive transport improves free energy estimation across states.",
                    translated: true,
                  },
                ],
              ],
            ]),
          }),
        };
      },
    });

    const session = new WorkbenchSession(
      "00000000-0000-4000-8000-000000000001",
      {
        pageId: "p1",
        url: () => "about:blank",
        title: async () => "test",
        snapshot: async () => ({
          url: "about:blank",
          title: "test",
          html: "",
          text: "",
          links: [],
        }),
        navigate: async () => undefined,
        click: async () => undefined,
        type: async () => undefined,
        scroll: async () => undefined,
        screenshot: async () => Buffer.alloc(0),
        close: async () => undefined,
      } as never,
      {
        max_actions: 10,
        max_model_calls: 1,
        max_retries: 1,
        max_bytes: 1024,
        deadline_ms: 10_000,
      },
    );

    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      session,
      translatedPage,
      assets: new Map([
        ["/", { contentType: "text/html", body: "<html></html>" }],
      ]),
    });
    try {
      // Login & register a Web client
      const authCookie = await workbenchLogin(server.origin);
      const root = await fetch(server.origin, {
        headers: { Cookie: authCookie },
      });
      const cookie = `${authCookie}; ${root.headers.get("set-cookie")!.split(";")[0]!}`;

      const clientRes = await fetch(`${server.origin}/api/clients`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: server.origin,
          "X-Workbench-Init": "1",
        },
        body: "{}",
      });
      expect(clientRes.status).toBe(201);
      const { client_id } = (await clientRes.json()) as { client_id: string };

      // Missing client_id rejected with 401
      const unauth = await fetch(
        `${server.origin}/api/translation/fulltext/layout?document_version_id=doc-ver-1&target_language=zh-Hans`,
        { headers: { Cookie: cookie } },
      );
      expect(unauth.status).toBe(401);

      // Valid layout request
      const layoutRes = await fetch(
        `${server.origin}/api/translation/fulltext/layout?document_version_id=doc-ver-1&target_language=zh-Hans&client_id=${encodeURIComponent(client_id)}`,
        { headers: { Cookie: cookie } },
      );
      expect(layoutRes.status).toBe(200);
      const layoutBody = (await layoutRes.json()) as TranslatedPageLayout;
      expect(layoutBody.rule_version).toBe(TRANSLATED_PAGE_RULE_VERSION);
      expect(layoutBody.pages).toHaveLength(3);
      expect(layoutBody.pages[0]!.status).toBe("ok");
      expect(layoutBody.pages[1]!.status).toBe("no-text-layer");

      // Fetch clean PDF with ETag
      const pdfRes = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?layout_key=${layoutBody.key}&client_id=${encodeURIComponent(client_id)}`,
        { headers: { Cookie: cookie } },
      );
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
      expect(pdfRes.headers.get("etag")).toBe(`"${layoutBody.key}"`);
      const cleanBuf = Buffer.from(await pdfRes.arrayBuffer());
      expect(cleanBuf.subarray(0, 5).toString("ascii")).toBe("%PDF-");

      // Conditional GET returns 304
      const notMod = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?layout_key=${layoutBody.key}&client_id=${encodeURIComponent(client_id)}`,
        {
          headers: {
            Cookie: cookie,
            "If-None-Match": `"${layoutBody.key}"`,
          },
        },
      );
      expect(notMod.status).toBe(304);

      // Missing translation returns 409 translated-page-unavailable
      const missingRes = await fetch(
        `${server.origin}/api/translation/fulltext/layout?document_version_id=missing-ver&target_language=zh-Hans&client_id=${encodeURIComponent(client_id)}`,
        { headers: { Cookie: cookie } },
      );
      expect(missingRes.status).toBe(409);
      expect(await missingRes.json()).toEqual({
        code: "translated-page-unavailable",
        reason: "translation-missing",
      });

      // Unknown clean-pdf key returns 404 translated-page-unavailable
      const unknownPdf = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?layout_key=${"0".repeat(64)}&client_id=${encodeURIComponent(client_id)}`,
        { headers: { Cookie: cookie } },
      );
      expect(unknownPdf.status).toBe(404);
      expect(await unknownPdf.json()).toEqual({
        code: "translated-page-unavailable",
        reason: "clean-pdf-not-found",
      });

      // A credential-looking parameter is still refused on this route.
      const badKey = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?key=${layoutBody.key}&client_id=${encodeURIComponent(client_id)}`,
        { headers: { Cookie: cookie } },
      );
      expect(badKey.status).toBe(400);
      expect((await badKey.json()).code).toBe("credential-in-url");
    } finally {
      await server.close();
      await session.close();
    }
  });

  it("ignores vertical rotated watermarks when matching body text and preserves them in clean.pdf", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-rot-");
    const pdfPath = join(dir, "rotated-watermark.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-rot.js");
    const script = `
var doc = new PDFDocument();
var fontSans = doc.addSimpleFont(new Font("Helvetica"));
var fontSerif = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: fontSerif, F2: fontSans } });
var content = [
  "BT",
  // Rotated 90-degree vertical margin watermark along the left edge (dir = [0, -1])
  "/F2 8 Tf 0 1 -1 0 18 180 Tm (Downloaded via Jilin University Library on 2026-12-09 for personal use only.) Tj",
  // Horizontal body lines at the same y-range as the vertical watermark
  "/F1 10 Tf",
  "1 0 0 1 56 500 Tm (Vertical margin watermarks must never merge into horizontal prose lines.) Tj",
  "1 0 0 1 56 486 Tm (Body paragraphs remain matched and the rotated watermark stays intact.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-body-rot",
            type: "text",
            role: "body",
            region: [80, 350, 900, 420],
            source:
              "Vertical margin watermarks must never merge into horizontal prose lines. Body paragraphs remain matched and the rotated watermark stays intact.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(shaHex("rot-pdf"), shaHex("rot-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(p1.groups).toHaveLength(1);
    expect(p1.groups[0]!.items[0]!.leaf_id).toBe("leaf-body-rot");
    expect(p1.groups[0]!.items[0]!.serif).toBe(true);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    // Re-extract clean.pdf: rotated watermark stays intact, horizontal prose is gone.
    const clean = await extractPdfGeometry(cleanPdfPath, runtime);
    const nonHoriz = clean.pages[0]!.lines.filter(
      (l) => l.horizontal === false,
    );
    expect(nonHoriz.length).toBeGreaterThan(0);
    expect(nonHoriz.map((l) => l.text).join(" ")).toContain(
      "Downloaded via Jilin University",
    );
    const horiz = clean.pages[0]!.lines.filter((l) => l.horizontal !== false);
    expect(horiz.map((l) => l.text).join(" ")).not.toContain(
      "Vertical margin watermarks",
    );
  });

  it("detects two columns below a full-width spanning title/abstract and reports bold + serif per item", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-cols-");
    const pdfPath = join(dir, "two-col.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-cols.js");
    const script = `
var doc = new PDFDocument();
var fontSansBold = doc.addSimpleFont(new Font("Helvetica-Bold"));
var fontSans = doc.addSimpleFont(new Font("Helvetica"));
var fontSerif = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { FB: fontSansBold, FS: fontSans, FR: fontSerif } });
var content = [
  "BT",
  // Full-width spanning sans-serif bold title at top
  "/FB 15 Tf",
  "1 0 0 1 50 720 Tm (Photophysical Design Principles of Transition Metal Complexes) Tj",
  // Full-width spanning abstract across the middle gutter
  "/FS 10 Tf",
  "1 0 0 1 50 692 Tm (This spanning abstract crosses the page center to verify that per-band column) Tj",
  "1 0 0 1 50 678 Tm (detection keeps the two-column body section below cleanly split into columns.) Tj",
  // Two-column serif body below (left col x=50..285, gutter 285..315, right col x=315..550)
  "/FR 10 Tf",
  "1 0 0 1 50 630 Tm (Left column first line introduces the model.) Tj",
  "1 0 0 1 50 616 Tm (Left column second line extends the study.) Tj",
  "1 0 0 1 50 602 Tm (Left column third line reports key yields.) Tj",
  "1 0 0 1 315 630 Tm (Right column first line examines dynamics.) Tj",
  "1 0 0 1 315 616 Tm (Right column second line discusses spectra.) Tj",
  "1 0 0 1 315 602 Tm (Right column third line concludes results.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-title",
            type: "title",
            role: "title",
            region: [70, 70, 920, 115],
            source:
              "Photophysical Design Principles of Transition Metal Complexes",
            translated: true,
          },
          {
            leaf_id: "leaf-abstract",
            type: "text",
            role: "abstract",
            region: [70, 115, 920, 165],
            source:
              "This spanning abstract crosses the page center to verify that per-band column detection keeps the two-column body section below cleanly split into columns.",
            translated: true,
          },
          {
            leaf_id: "leaf-left-col",
            type: "text",
            role: "body",
            region: [70, 195, 480, 260],
            source:
              "Left column first line introduces the model. Left column second line extends the study. Left column third line reports key yields.",
            translated: true,
          },
          {
            leaf_id: "leaf-right-col",
            type: "text",
            role: "body",
            region: [505, 195, 920, 260],
            source:
              "Right column first line examines dynamics. Right column second line discusses spectra. Right column third line concludes results.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(shaHex("col-pdf"), shaHex("col-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    const items = p1.groups.flatMap((g) => g.items);
    const titleItem = items.find((i) => i.leaf_id === "leaf-title")!;
    const absItem = items.find((i) => i.leaf_id === "leaf-abstract")!;
    const leftItem = items.find((i) => i.leaf_id === "leaf-left-col")!;
    const rightItem = items.find((i) => i.leaf_id === "leaf-right-col")!;

    expect(titleItem.bold).toBe(true);
    expect(titleItem.serif).toBe(false);
    expect(absItem.bold).toBe(false);
    expect(absItem.serif).toBe(false);
    expect(leftItem.serif).toBe(true);
    expect(rightItem.serif).toBe(true);

    // Left and right columns stay in separate groups with disjoint x ranges.
    const leftGroup = p1.groups.find((g) =>
      g.items.some((i) => i.leaf_id === "leaf-left-col"),
    )!;
    const rightGroup = p1.groups.find((g) =>
      g.items.some((i) => i.leaf_id === "leaf-right-col"),
    )!;
    expect(leftGroup).not.toBe(rightGroup);
    expect(leftGroup.box[2]).toBeLessThan(rightGroup.box[0]);
  });

  it("classifies first-line-indented justified paragraphs as justify rather than right", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-align-");
    const pdfPath = join(dir, "indent-justify.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-align.js");
    // Draw a 2-line and a 4-line first-line-indented justified paragraph (both
    // with continuation lines aligned at x=72 and non-last lines reaching x≈500).
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 10 Tf",
  // 2-line paragraph with first-line indent (+18pt) and both lines flush at right margin (~495)
  "1 0 0 1 90 700 Tm 0.9 Tw (All other d-electron configurations show clear ligand field effects across many complex) Tj",
  "1 0 0 1 72 686 Tm 0.8 Tw (families, producing distinct excited-state lifetimes across coordination geometries in work.) Tj",
  // 4-line paragraph with first-line indent (+18pt), first 3 lines flush right (~495), last line short
  "1 0 0 1 90 656 Tm 0.9 Tw (Although extensive works have examined precious metal emitters for practical lighting,) Tj",
  "1 0 0 1 72 642 Tm 0.6 Tw (earth-abundant manganese complexes offer a compelling sustainable alternative for optical) Tj",
  "1 0 0 1 72 628 Tm 0.8 Tw (devices because their emission wavelengths can be tuned systematically by ligand design) Tj",
  "1 0 0 1 72 614 Tm 0 Tw (across the visible spectrum.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-two-line",
            type: "text",
            role: "body",
            region: [100, 100, 860, 150],
            source:
              "All other d-electron configurations show clear ligand field effects across many complex families, producing distinct excited-state lifetimes across coordination geometries in work.",
            translated: true,
          },
          {
            leaf_id: "leaf-four-line",
            type: "text",
            role: "body",
            region: [100, 160, 860, 240],
            source:
              "Although extensive works have examined precious metal emitters for practical lighting, earth-abundant manganese complexes offer a compelling sustainable alternative for optical devices because their emission wavelengths can be tuned systematically by ligand design across the visible spectrum.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("align-pdf"),
      shaHex("align-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    const items = p1.groups.flatMap((g) => g.items);
    const twoLine = items.find((i) => i.leaf_id === "leaf-two-line")!;
    const fourLine = items.find((i) => i.leaf_id === "leaf-four-line")!;

    expect(twoLine.first_x).toBeGreaterThan(twoLine.hang_x + 10);
    expect(twoLine.align).toBe("justify");
    expect(fourLine.first_x).toBeGreaterThan(fourLine.hang_x + 10);
    expect(fourLine.align).toBe("justify");
  });

  it("includes and redacts a very short trailing paragraph line beyond 90% coverage", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-tail-");
    const pdfPath = join(dir, "short-tail.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-tail.js");
    // 3-line caption where lines 1-2 cover >91% of source text and the 3rd line
    // ("excited state.") is very short and sits just below the initial region bottom.
    // A kept line further below verifies redaction does not over-delete.
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 9 Tf",
  "1 0 0 1 72 700 Tm (Figure 1. Representative photophysical relaxation pathways that control the) Tj",
  "1 0 0 1 72 689 Tm (lifetime and photochemical reactivity from an electronically) Tj",
  "1 0 0 1 72 678 Tm (excited state.) Tj",
  "1 0 0 1 72 640 Tm (Kept unrelated note below figure caption.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-fig1",
            type: "caption",
            role: "caption",
            // Tight MinerU box that stops right after line 2 (y≈108pt out of 792pt => 136/1000)
            region: [110, 105, 860, 136],
            source:
              "Figure 1. Representative photophysical relaxation pathways that control the lifetime and photochemical reactivity from an electronically excited state.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(shaHex("tail-pdf"), shaHex("tail-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    const report1 = result.reports[0]!;
    expect(p1.status).toBe("ok");
    expect(report1.residue).toBe(0);
    expect(report1.lost).toBe(0);

    const item = p1.groups
      .flatMap((g) => g.items)
      .find((i) => i.leaf_id === "leaf-fig1")!;
    expect(item.lines).toHaveLength(3);

    const cleanGeom = await extractPdfGeometry(cleanPdfPath, runtime);
    const cleanText = cleanGeom.pages[0]!.lines.map((l) => l.text).join("\n");
    expect(cleanText).not.toMatch(/excited/i);
    expect(cleanText).not.toMatch(/state/i);
    expect(cleanText).toContain("Kept unrelated note below figure caption.");
  });

  it("keeps a table wrapped beside body text intact and reports it as an obstacle", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-wrap-");
    const pdfPath = join(dir, "wraptable.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-wrap.js");
    // Full-width lead paragraph, followed by 4 lines wrapped left of a kept
    // side table (gap ≈ 18pt > 1x font size and > 4x word space), followed by
    // a full-width continuation paragraph below the table.
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 10 Tf",
  "1 0 0 1 72 700 Tm (We evaluate the proposed method across diverse synthetic benchmarks and complex molecular systems in this section.) Tj",
  "1 0 0 1 72 684 Tm (Comparison with Neural TI. We report the results on) Tj",
  "1 0 0 1 72 672 Tm (standard benchmarks. For accuracy it is crucial that) Tj",
  "1 0 0 1 72 660 Tm (the learned energy matches the sample distribution) Tj",
  "1 0 0 1 72 648 Tm (along the entire interpolant path with preconditioning.) Tj",
  "1 0 0 1 72 632 Tm (Details of the preconditioning design, hyperparameters, and further ablations are provided in Appendix F of the paper.) Tj",
  "ET",
  // Side table at x=365..500, y_pdf=648..684 (top-down y ≈ 108..144)
  "q 0.5 w 365 686 m 500 686 l S 365 646 m 500 646 l S Q",
  "BT /F1 8 Tf",
  "1 0 0 1 368 676 Tm (Table 1: Benchmark) Tj",
  "1 0 0 1 368 662 Tm (GMM-40) Tj",
  "1 0 0 1 428 662 Tm (0.1 +/- 0.2) Tj",
  "1 0 0 1 368 651 Tm (LJ-79) Tj",
  "1 0 0 1 428 651 Tm (356.9 +/- 1.8) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-lead",
            type: "text",
            role: "body",
            region: [110, 105, 880, 130],
            source:
              "We evaluate the proposed method across diverse synthetic benchmarks and complex molecular systems in this section.",
            translated: true,
          },
          {
            leaf_id: "leaf-wrapped",
            type: "text",
            role: "body",
            region: [110, 130, 580, 195],
            source:
              "Comparison with Neural TI. We report the results on standard benchmarks. For accuracy it is crucial that the learned energy matches the sample distribution along the entire interpolant path with preconditioning.",
            translated: true,
          },
          {
            leaf_id: "leaf-table",
            type: "table",
            role: "body",
            region: [596, 130, 825, 195],
            source: "Table 1: Benchmark GMM-40 0.1 +/- 0.2 LJ-79 356.9 +/- 1.8",
            translated: false,
          },
          {
            leaf_id: "leaf-after",
            type: "text",
            role: "body",
            region: [110, 195, 880, 225],
            source:
              "Details of the preconditioning design, hyperparameters, and further ablations are provided in Appendix F of the paper.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(shaHex("wrap-pdf"), shaHex("wrap-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    const report1 = result.reports[0]!;
    expect(p1.status).toBe("ok");
    expect(report1.residue).toBe(0);
    expect(report1.lost).toBe(0);
    expect(p1.unplaced).toEqual([]);

    // The wrapped body group must report the kept side table in `obstacles`.
    const wrapGroup = p1.groups.find((g) =>
      g.items.some((i) => i.leaf_id === "leaf-wrapped"),
    )!;
    expect(wrapGroup).toBeDefined();
    expect(wrapGroup.obstacles).toBeDefined();
    expect(wrapGroup.obstacles!.length).toBeGreaterThan(0);
    expect(
      wrapGroup.obstacles!.some((ob) => ob[0] >= 355 && ob[2] >= 460),
    ).toBe(true);

    const wrappedItem = wrapGroup.items.find(
      (i) => i.leaf_id === "leaf-wrapped",
    )!;
    expect(Math.max(...wrappedItem.lines.map((l) => l[2]))).toBeLessThan(360);

    // Verify all table numbers and caption survive untouched in clean.pdf.
    const cleanGeom = await extractPdfGeometry(cleanPdfPath, runtime);
    const cleanText = cleanGeom.pages[0]!.lines.map((l) => l.text).join("\n");
    expect(cleanText).toContain("Table 1: Benchmark");
    expect(cleanText).toContain("GMM-40");
    expect(cleanText).toContain("356.9");
    expect(cleanText).not.toContain("Comparison with Neural TI");
  });

  it("refuses to redact and moves a leaf to unplaced when a redaction box contains foreign words", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-own-");
    const pdfPath = join(dir, "foreign.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-foreign.js");
    // A line whose redaction box inevitably contains foreign tokens ("FOREIGNTABLE 9994")
    // sitting right next to the leaf's prose with normal single-space gap.
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 10 Tf",
  "1 0 0 1 72 700 Tm (Adaptive transport improves free energy estimation across states in) Tj",
  "1 0 0 1 72 686 Tm (many molecular benchmark systems and FOREIGNTABLE 9994) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const sourceText =
      "Adaptive transport improves free energy estimation across states in many molecular benchmark systems and";
    const geom = await extractPdfGeometry(pdfPath, runtime);
    const pg = geom.pages[0]!;
    expect(
      redactionBoxBelongsToLeaf(pg.lines[1]!.tight, pg.lines, sourceText),
    ).toBe(false);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-foreign-1",
            type: "text",
            role: "body",
            region: [100, 100, 900, 160],
            source: sourceText,
            translated: true,
          },
        ],
      ],
    ]);

    const plan = planPageLayout(pg, blocksByPage.get(0)!);
    expect(plan.ownership_rejected).toBe(1);
    expect(plan.matched_leaves).toBe(0);
    expect(plan.redact_rects).toEqual([]);
    expect(plan.unplaced).toEqual(["leaf-foreign-1"]);

    const key = computeTranslatedPageKey(shaHex("own-pdf"), shaHex("own-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });
    expect(result.layout.pages[0]!.unplaced).toEqual(["leaf-foreign-1"]);

    const cleanGeom = await extractPdfGeometry(cleanPdfPath, runtime);
    const cleanText = cleanGeom.pages[0]!.lines.map((l) => l.text).join("\n");
    expect(cleanText).toContain("FOREIGNTABLE");
    expect(cleanText).toContain("9994");
  });

  it("extracts color_runs for non-dominant colored citations and references", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-color-");
    const pdfPath = join(dir, "colors.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-color.js");
    // Black paragraph with blue citation ("Zwanzig", "1954") and red section/eq refs ("Section 2", "34").
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 10 Tf",
  "0 0 0 rg 1 0 0 1 72 700 Tm (Free energy perturbation [FEP, ) Tj",
  "0.478 0.471 0.722 rg (Zwanzig) Tj",
  "0 0 0 rg (, ) Tj",
  "0.478 0.471 0.722 rg (1954) Tj",
  "0 0 0 rg (] is reviewed in ) Tj",
  "0.753 0.314 0.094 rg (Section 2) Tj",
  "0 0 0 rg ( and eq. \\\\() Tj",
  "0.753 0.314 0.094 rg (34) Tj",
  "0 0 0 rg (\\\\).) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-color-1",
            type: "text",
            role: "body",
            region: [100, 100, 900, 140],
            source:
              "Free energy perturbation [FEP, Zwanzig, 1954] is reviewed in Section 2 and eq. (34).",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(shaHex("col-pdf"), shaHex("col-tr"));
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const item = result.layout.pages[0]!.groups[0]!.items[0]!;
    expect(item.color).toBe("#000000");
    expect(item.color_runs).toEqual([
      { text: "Zwanzig", color: "#7a78b8" },
      { text: "1954", color: "#7a78b8" },
      { text: "Section 2", color: "#c05018" },
      { text: "34", color: "#c05018" },
    ]);
  });

  it("generates only the requested 4-page window, deduplicates concurrent page requests, and serves single-page clean-pdf", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-win-");
    const pdfPath = join(dir, "eight-pages.pdf");
    const scriptPath = join(dir, "mk-8p.js");
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var resources = doc.addObject({ Font: { F1: font } });
for (var p = 1; p <= 8; p++) {
  var content = [
    "BT /F1 11 Tf",
    "1 0 0 1 72 700 Tm (Synthetic page " + p + " paragraph content for per-page window test.) Tj",
    "ET"
  ].join("\\n");
  var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
  doc.insertPage(-1, page);
}
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const pdfBytes = await readFile(pdfPath);
    const blocksByPage = new Map<
      number,
      readonly TranslatedPageSourceBlock[]
    >();
    for (let p = 0; p < 8; p++) {
      blocksByPage.set(p, [
        {
          leaf_id: `leaf-p${p + 1}`,
          type: "text",
          role: "body",
          region: [100, 100, 900, 140],
          source: `Synthetic page ${p + 1} paragraph content for per-page window test.`,
          translated: true,
        },
      ]);
    }

    const cacheDir = join(dir, "cache");
    let loadCalls = 0;
    const service = new TranslatedPageService({
      cacheDir,
      language: "zh-Hans",
      resolveRuntime: async () => runtime,
      resolveMaterial: async () => ({
        primary_pdf_sha256: shaHex("8p-pdf"),
        translation_sha256: shaHex("8p-tr"),
        loadInputs: async () => {
          loadCalls++;
          return { pdfBytes, blocksByPage };
        },
      }),
    });

    // Concurrent requests for page 1 and page 2 share one 4-page window generation [1..4].
    const [l1, l2] = await Promise.all([
      service.layout("doc-8p", "zh-Hans", undefined, "1-1"),
      service.layout("doc-8p", "zh-Hans", undefined, "2-2"),
    ]);
    expect(loadCalls).toBe(1);
    expect(l1.rule_version).toBe(TRANSLATED_PAGE_RULE_VERSION);
    expect(l1.pages.map((p) => p.page)).toEqual([1]);
    expect(l2.pages.map((p) => p.page)).toEqual([2]);

    // Only window pages 1..4 exist in cache; pages 5..8 were not generated.
    const cachedFiles = await readdir(join(cacheDir, l1.key));
    for (let p = 1; p <= 4; p++) {
      expect(cachedFiles).toContain(`page-${p}.json`);
      expect(cachedFiles).toContain(`page-${p}.pdf`);
    }
    for (let p = 5; p <= 8; p++) {
      expect(cachedFiles).not.toContain(`page-${p}.json`);
      expect(cachedFiles).not.toContain(`page-${p}.pdf`);
    }

    // Requesting page 3..4 hits cache without triggering another generation.
    const l34 = await service.layout("doc-8p", "zh-Hans", undefined, "3-4");
    expect(loadCalls).toBe(1);
    expect(l34.pages.map((p) => p.page)).toEqual([3, 4]);

    // Verify HTTP routes support `pages=a-b` and `page=n`, ETag/304, and 400/404 errors.
    const session = new WorkbenchSession(
      "00000000-0000-4000-8000-000000000002",
      {
        start: async () => undefined,
        navigate: async () => ({ url: "about:blank", title: "" }),
        snapshot: async () => ({ url: "about:blank", title: "", text: "" }),
        screenshot: async () => Buffer.alloc(0),
        close: async () => undefined,
      } as never,
      {
        max_actions: 10,
        max_model_calls: 1,
        max_retries: 1,
        max_bytes: 1024,
        deadline_ms: 10_000,
      },
    );
    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      session,
      translatedPage: service,
      assets: new Map([
        ["/", { contentType: "text/html", body: "<html></html>" }],
      ]),
    });
    try {
      const authCookie = await workbenchLogin(server.origin);
      const root = await fetch(server.origin, {
        headers: { Cookie: authCookie },
      });
      const cookie = `${authCookie}; ${root.headers.get("set-cookie")!.split(";")[0]!}`;
      const clientRes = await fetch(`${server.origin}/api/clients`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: server.origin,
          "X-Workbench-Init": "1",
        },
        body: "{}",
      });
      expect(clientRes.status).toBe(201);
      const { client_id: clientId } = (await clientRes.json()) as {
        client_id: string;
      };
      const headers = { Cookie: cookie };

      const layoutRes = await fetch(
        `${server.origin}/api/translation/fulltext/layout?client_id=${clientId}&document_version_id=doc-8p&target_language=zh-Hans&pages=1-2`,
        { headers },
      );
      expect(layoutRes.status).toBe(200);
      const layoutBody = (await layoutRes.json()) as TranslatedPageLayout;
      expect(layoutBody.pages.map((p) => p.page)).toEqual([1, 2]);
      expect(loadCalls).toBe(1);

      const pdfRes = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?client_id=${clientId}&layout_key=${l1.key}&page=1`,
        { headers },
      );
      expect(pdfRes.status).toBe(200);
      const etag = pdfRes.headers.get("etag");
      expect(etag).toBe(`"${l1.key}-p1"`);
      const singlePdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
      const singlePdfPath = join(dir, "returned-p1.pdf");
      await writeFile(singlePdfPath, singlePdfBytes);
      const singleGeom = await extractPdfGeometry(singlePdfPath, runtime);
      expect(singleGeom.page_count).toBe(1);
      expect(singleGeom.pages[0]!.total_non_space_chars).toBe(0);

      // 304 on matching ETag
      const notMod = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?client_id=${clientId}&layout_key=${l1.key}&page=1`,
        { headers: { ...headers, "If-None-Match": etag! } },
      );
      expect(notMod.status).toBe(304);

      // 404 for ungenerated page 6 clean-pdf
      const missingRes = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?client_id=${clientId}&layout_key=${l1.key}&page=6`,
        { headers },
      );
      expect(missingRes.status).toBe(404);

      // 400 for invalid pages/page query params
      const badPages = await fetch(
        `${server.origin}/api/translation/fulltext/layout?client_id=${clientId}&document_version_id=doc-8p&target_language=zh-Hans&pages=5-2`,
        { headers },
      );
      expect(badPages.status).toBe(400);

      const badPage = await fetch(
        `${server.origin}/api/translation/fulltext/clean-pdf?client_id=${clientId}&layout_key=${l1.key}&page=0`,
        { headers },
      );
      expect(badPage.status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("places two side-by-side figure captions separately even with a narrow (~7.5pt) gutter and image-box regions", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-sidecaps-");
    const pdfPath = join(dir, "side-by-side-captions.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-sidecaps.js");
    // Full-width body paragraph above and below; in the middle band two plots
    // sit side-by-side with a ~7.5pt horizontal gap between their captions:
    //   Left caption:  x ≈ 108..345.5, y ≈ 322..342 (2 lines)
    //   Right caption: x ≈ 353..504,   y ≈ 322..354 (3 lines, justified first line)
    // Both caption leaves carry the figure image bbox above (y ≈ 206..311) rather
    // than the caption text bbox, matching real MinerU output on side-by-side minipages.
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  // Plot boxes and kept axis labels inside y=206..311 (PDF bottom-up y=481..586)
  "0.5 w 110 481 232 105 re S 360 481 136 105 re S",
  "BT",
  // Full-width top intro line (PDF y=600 -> top-down y≈182)
  "/F1 10 Tf",
  "1 0 0 1 108 600 Tm (Figure 2: Overview of training dynamics and estimator comparison across the full page width.) Tj",
  // Kept axis labels inside right plot (PDF y=540, 500 -> top-down y≈252, 292)
  "/F1 6 Tf",
  "1 0 0 1 368 540 Tm (density) Tj",
  "1 0 0 1 405 486 Tm (magnetization) Tj",
  // Side-by-side captions below the two figures (PDF y=462, 451, 440 -> top-down y≈322, 333, 344)
  "/F1 10 Tf",
  // Left caption line 1 ends near x=345.5; right caption starts at x=353 (~7.5pt gutter)
  "1 0 0 1 108 462 Tm (Figure 3: Eight example lattice configurations. We can see) Tj",
  "1 0 0 1 108 451 Tm (that the lattices are either mostly positive or negative.) Tj",
  "1 0 0 1 353 462 Tm (Figure 4:) Tj",
  "1 0 0 1 404 462 Tm (Umbrella samples and) Tj",
  "1 0 0 1 353 451 Tm (reweighted histogram. We denote the) Tj",
  "1 0 0 1 353 440 Tm (two umbrellas as ua and ub.) Tj",
  // Full-width body paragraph below (PDF y=400 -> top-down y≈382)
  "1 0 0 1 108 400 Tm (We evaluate the method on a wide range of systems from toy mixtures to molecular simulations.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-fig2-cap",
            type: "caption",
            role: "methods",
            region: [176, 225, 825, 252],
            source:
              "Figure 2: Overview of training dynamics and estimator comparison across the full page width.",
            translated: true,
          },
          {
            leaf_id: "leaf-fig3-img",
            type: "image",
            role: "methods",
            region: [179, 260, 560, 393],
            source: "",
            translated: false,
          },
          {
            leaf_id: "leaf-fig3-cap",
            type: "caption",
            role: "methods",
            // Image bbox above the caption text
            region: [179, 260, 560, 393],
            source:
              "Figure 3: Eight example lattice configurations. We can see that the lattices are either mostly positive or negative.",
            translated: true,
          },
          {
            leaf_id: "leaf-fig4-img",
            type: "image",
            role: "methods",
            region: [588, 260, 810, 393],
            source: "",
            translated: false,
          },
          {
            leaf_id: "leaf-fig4-cap",
            type: "caption",
            role: "methods",
            // Image bbox above the caption text
            region: [588, 260, 810, 393],
            source:
              "Figure 4: Umbrella samples and reweighted histogram. We denote the two umbrellas as ua and ub.",
            translated: true,
          },
          {
            leaf_id: "leaf-body-below",
            type: "text",
            role: "results-discussion",
            region: [176, 480, 825, 515],
            source:
              "We evaluate the method on a wide range of systems from toy mixtures to molecular simulations.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("sidecaps-pdf"),
      shaHex("sidecaps-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    const fig3Group = p1.groups.find((g) =>
      g.items.some((i) => i.leaf_id === "leaf-fig3-cap"),
    );
    const fig4Group = p1.groups.find((g) =>
      g.items.some((i) => i.leaf_id === "leaf-fig4-cap"),
    );
    expect(fig3Group).toBeDefined();
    expect(fig4Group).toBeDefined();
    expect(fig3Group).not.toBe(fig4Group);
    // Left and right side-by-side captions occupy disjoint horizontal boxes.
    expect(fig3Group!.box[2]).toBeLessThan(fig4Group!.box[0]);

    // Clean PDF removed all caption text while preserving plot axis labels.
    const clean = await extractPdfGeometry(cleanPdfPath, runtime);
    const remaining = clean.pages[0]!.lines.map((l) => l.text).join(" ");
    expect(remaining).not.toContain("Figure 3");
    expect(remaining).not.toContain("Figure 4");
    expect(remaining).toContain("density");
    expect(remaining).toContain("magnetization");
  });

  it("keeps wide-word-space justified body lines flush with column margins intact and accepts publisher-encoded dashes", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-justified-");
    const pdfPath = join(dir, "justified-wide-gap.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-justified.js");
    // Single 250pt column (x=40..290) with 8pt Times-Roman justified prose.
    // Line 2 has huge stretched inter-word spaces (~16-20pt, > 2x font size)
    // between long chemical names while its left (40) and right (290) edges
    // align with the neighboring justified lines in the column.
    // Line 3 contains Elsevier-style font-encoded en-dashes (`[1e4]`, `UVevis`).
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 8 Tf",
  "1 0 0 1 40 700 Tm 2.3 Tw (Dye-sensitized solar cells have drawn tremendous interest across many) Tj",
  "1 0 0 1 40 689 Tm 0 Tw (benzo[1,9]quinolizino) Tj",
  "1 0 0 1 134 689 Tm (acridine) Tj",
  "1 0 0 1 184 689 Tm (derivatives) Tj",
  "1 0 0 1 240 689 Tm (were) Tj",
  "1 0 0 1 273 689 Tm (used) Tj",
  "1 0 0 1 40 678 Tm 1.5 Tw (as sensitizers [1e4] and studied by UVevis spectroscopy in solution with) Tj",
  "1 0 0 1 40 667 Tm 3.4 Tw (high conversion efficiency and strong electron-donating capability in) Tj",
  "1 0 0 1 40 656 Tm 0 Tw (practical photovoltaic devices.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-justified-chem",
            type: "text",
            role: "body",
            region: [60, 100, 490, 200],
            source:
              "Dye-sensitized solar cells have drawn tremendous interest across many benzo[1,9]quinolizino acridine derivatives were used as sensitizers [1-4] and studied by UV-vis spectroscopy in solution with high conversion efficiency and strong electron-donating capability in practical photovoltaic devices.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("justified-pdf"),
      shaHex("justified-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    const item = p1.groups.flatMap((g) => g.items)[0]!;
    expect(item.leaf_id).toBe("leaf-justified-chem");
    // All 5 visual lines stay intact (the wide-gap 2nd line was NOT split).
    expect(item.lines.length).toBe(5);
    expect(item.align).toBe("justify");

    const clean = await extractPdfGeometry(cleanPdfPath, runtime);
    expect(clean.pages[0]!.total_non_space_chars).toBe(0);
  });

  it("splits a single leaf separated by an intervening figure into two parts with label-cut translation and continues", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-splitcluster-");
    const pdfPath = join(dir, "split-caption.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-split.js");
    // One merged caption leaf spans two separated vertical clusters:
    //   Cluster 0 (above Figure 3 image): y≈180..201 (Figure 2 caption, full width)
    //   Intervening Figure 3 image box + Figure 4 image box: y≈207..311
    //   Cluster 1 (below Figure 3 image): y≈322..342 (Figure 3 caption, left col)
    // Beside Cluster 1 sits Figure 4 caption on the right col (y≈322..354).
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "0.5 w 110 481 232 105 re S 360 481 136 105 re S",
  "BT /F1 10 Tf",
  "1 0 0 1 108 602 Tm (Figure 2: Two states of the reference molecule and their estimator dynamics along training in both) Tj",
  "1 0 0 1 108 591 Tm (benchmark systems under standard equilibrium sampling conditions and comparisons.) Tj",
  "1 0 0 1 108 462 Tm (Figure 3: Eight example lattice configurations. We can see) Tj",
  "1 0 0 1 108 451 Tm (that the lattices are either mostly positive or negative.) Tj",
  "1 0 0 1 353 462 Tm (Figure 4: Umbrella samples and) Tj",
  "1 0 0 1 353 451 Tm (reweighted histogram. We denote the) Tj",
  "1 0 0 1 353 440 Tm (two umbrella windows in equilibrium.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const mergedId = "leaf-merged-fig23";
    const fig4Id = "leaf-fig4";
    const fullMergedTrans =
      "图 2: 参考分子的两个状态及其在两个测试体系中随迭代变化的训练动态。图 3: 八个晶格构型示例，展示了网格上大多为正或为负的自旋畴。";

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-fig3-img",
            type: "image",
            role: "methods",
            region: [179, 261, 560, 393],
            source: "",
            translated: false,
          },
          {
            leaf_id: mergedId,
            type: "caption",
            role: "methods",
            region: [179, 261, 560, 393],
            source:
              "Figure 2: Two states of the reference molecule and their estimator dynamics along training in both benchmark systems under standard equilibrium sampling conditions and comparisons. Figure 3: Eight example lattice configurations. We can see that the lattices are either mostly positive or negative.",
            translated: true,
            translation: fullMergedTrans,
          },
          {
            leaf_id: "leaf-fig4-img",
            type: "image",
            role: "methods",
            region: [588, 261, 810, 393],
            source: "",
            translated: false,
          },
          {
            leaf_id: fig4Id,
            type: "caption",
            role: "methods",
            region: [588, 261, 810, 393],
            source:
              "Figure 4: Umbrella samples and reweighted histogram. We denote the two umbrella windows in equilibrium.",
            translated: true,
            translation: "图 4: 平衡态下两个伞形窗口的样本与重加权直方图。",
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("splitcluster-pdf"),
      shaHex("splitcluster-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    const mergedParts = p1.groups
      .flatMap((g) => g.items.map((item) => ({ group: g, item })))
      .filter((x) => x.item.leaf_id === mergedId);
    expect(mergedParts.length).toBe(2);

    const [part0, part1] = mergedParts as [
      (typeof mergedParts)[number],
      (typeof mergedParts)[number],
    ];
    // Part 0 stays strictly above the image (y < 208); Part 1 stays below the image (y > 315).
    expect(part0.group).not.toBe(part1.group);
    expect(part0.group.box[3]).toBeLessThanOrEqual(210);
    expect(part1.group.box[1]).toBeGreaterThanOrEqual(315);
    expect(part0.item.continues).toBeNull();
    expect(part1.item.continues).toBe(mergedId);
    expect(part0.item.translation).toBe(
      "图 2: 参考分子的两个状态及其在两个测试体系中随迭代变化的训练动态。",
    );
    expect(part1.item.translation).toBe(
      "图 3: 八个晶格构型示例，展示了网格上大多为正或为负的自旋畴。",
    );

    // Proportional fallback when the second cluster has no figure/table label.
    const propCut = splitLeafClusterTranslation(
      "第一部分讨论样品制备方法。第二部分展示实验测量结果。",
      [
        "The first half discusses sample preparation methods.",
        "The second half presents experimental measurement results.",
      ],
    );
    expect(propCut).toEqual([
      "第一部分讨论样品制备方法。",
      "第二部分展示实验测量结果。",
    ]);

    // Contract round-trip preserves continues and translation.
    const parsed = parseTranslatedPageLayoutPage(
      JSON.parse(JSON.stringify(p1)),
    );
    const parsedParts = parsed.groups
      .flatMap((g) => g.items)
      .filter((i) => i.leaf_id === mergedId);
    expect(parsedParts[0]!.continues).toBeNull();
    expect(parsedParts[0]!.translation).toBe(part0.item.translation);
    expect(parsedParts[1]!.continues).toBe(mergedId);
    expect(parsedParts[1]!.translation).toBe(part1.item.translation);
  });

  it("links cross-column paragraph continuations via unit_id and paragraph-break-v3 while keeping backward-compatible parsing", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-continues-");
    const pdfPath = join(dir, "continues.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-continues.js");
    // Two columns:
    //   Left col:  leaf-u1 (bottom part 1 of shared unit), leaf-pb1 (part 1 merged only via paragraph-break-v3)
    //   Right col: leaf-u2 (continues leaf-u1 via unit_id), leaf-pb2 (continues leaf-pb1 via paragraph-break-v3),
    //              leaf-sep (explicit "keep" decision -> continues: null)
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Times-Roman"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 9 Tf",
  // Left column (x=45..280)
  "1 0 0 1 45 700 Tm (Dye-sensitized solar cells have drawn tremendous interest) Tj",
  "1 0 0 1 45 688 Tm (in recent years due to their relatively low cost and easy) Tj",
  "1 0 0 1 45 650 Tm (Electronically excited states can generally decay via two) Tj",
  "1 0 0 1 45 638 Tm (competing relaxation channels inside molecular complexes) Tj",
  // Right column (x=315..555)
  "1 0 0 1 315 700 Tm (fabrication, environment-friendly features, and very high) Tj",
  "1 0 0 1 315 688 Tm (photovoltaic conversion efficiency across solar devices.) Tj",
  "1 0 0 1 315 650 Tm (namely nonradiative vibrational decay and direct radiative) Tj",
  "1 0 0 1 315 638 Tm (luminescence emission observed across transition metals.) Tj",
  "1 0 0 1 315 600 Tm (This separate paragraph starts a new topic independently.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const rawBlocks = [
      {
        leaf_id: "leaf-u1",
        type: "text",
        role: "introduction",
        region: [70, 100, 470, 150] as const,
        page_index: 0,
        source:
          "Dye-sensitized solar cells have drawn tremendous interest in recent years due to their relatively low cost and easy",
      },
      {
        leaf_id: "leaf-u2",
        type: "text",
        role: "introduction",
        region: [510, 100, 920, 150] as const,
        page_index: 0,
        source:
          "fabrication, environment-friendly features, and very high photovoltaic conversion efficiency across solar devices.",
      },
      {
        leaf_id: "leaf-pb1",
        type: "text",
        role: "results-discussion",
        region: [70, 165, 470, 215] as const,
        page_index: 0,
        source:
          "Electronically excited states can generally decay via two competing relaxation channels inside molecular complexes",
      },
      {
        leaf_id: "leaf-pb2",
        type: "text",
        role: "results-discussion",
        region: [510, 165, 920, 215] as const,
        page_index: 0,
        source:
          "namely nonradiative vibrational decay and direct radiative luminescence emission observed across transition metals.",
      },
      {
        leaf_id: "leaf-sep",
        type: "text",
        role: "results-discussion",
        region: [510, 225, 920, 260] as const,
        page_index: 0,
        source: "This separate paragraph starts a new topic independently.",
      },
    ];

    const translationFile: DocumentTranslationFile = {
      schema_version: 1,
      literature_id: "lit-1",
      asset_id: "asset-1",
      document_version_id: "doc-1",
      annotation_id: "ann-1",
      content_version: shaHex("cv"),
      target_language: "zh-Hans",
      status: "complete",
      units: [
        // Source 1: shared unit_id across leaf-u1 -> leaf-u2
        {
          unit_id: "leaf-u1",
          segment_ids: ["leaf-u1", "leaf-u2"],
          source_sha256: shaHex("u12"),
          translation:
            "染料敏化太阳能电池因成本低、制备简便、环境友好和光电转换效率高而受到广泛关注。",
          model: "test",
          prompt_version: "document-translation-v4",
        },
        // Source 2: leaf-pb1 and leaf-pb2 were translated as SEPARATE units (no shared unit_id)
        {
          unit_id: "leaf-pb1",
          segment_ids: ["leaf-pb1"],
          source_sha256: shaHex("pb1"),
          translation: "电子激发态通常可以通过分子配合物中的两条竞争通道弛豫",
          model: "test",
          prompt_version: "document-translation-v4",
        },
        {
          unit_id: "leaf-pb2",
          segment_ids: ["leaf-pb2"],
          source_sha256: shaHex("pb2"),
          translation: "即非辐射振动弛豫以及在过渡金属中观察到的直接辐射发光。",
          model: "test",
          prompt_version: "document-translation-v4",
        },
        {
          unit_id: "leaf-sep",
          segment_ids: ["leaf-sep"],
          source_sha256: shaHex("sep"),
          translation: "这一独立段落开启了一个新主题。",
          model: "test",
          prompt_version: "document-translation-v4",
        },
      ],
    };

    const arrangement = {
      break_candidates: [
        {
          candidate_id: "cand-merge-pb",
          left_leaf_id: "leaf-pb1",
          right_leaf_id: "leaf-pb2",
          skipped_leaf_ids: [],
          input_sha256: shaHex("in"),
          rule_version: "paragraph-break-v3",
          left_ends_with_hyphen: false,
          boundary: "column" as const,
          automatic: false,
        },
        {
          candidate_id: "cand-keep-sep",
          left_leaf_id: "leaf-pb2",
          right_leaf_id: "leaf-sep",
          skipped_leaf_ids: [],
          input_sha256: shaHex("in"),
          rule_version: "paragraph-break-v3",
          left_ends_with_hyphen: false,
          boundary: null,
          automatic: false,
        },
      ],
      break_decisions: [
        { candidate_id: "cand-merge-pb", decision: "merge" as const },
        {
          candidate_id: "cand-keep-sep",
          decision: "keep" as const,
          reason: "new paragraph",
        },
      ],
      operations: [],
    };

    const blocksByPage = mapBlocksByPage(
      rawBlocks,
      translationFile,
      arrangement,
    );
    const key = computeTranslatedPageKey(
      shaHex("continues-pdf"),
      shaHex("continues-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);

    const byId = new Map(
      p1.groups.flatMap((g) => g.items).map((it) => [it.leaf_id, it]),
    );
    expect(byId.get("leaf-u1")!.continues).toBeNull();
    expect(byId.get("leaf-u2")!.continues).toBe("leaf-u1");
    expect(byId.get("leaf-pb1")!.continues).toBeNull();
    expect(byId.get("leaf-pb2")!.continues).toBe("leaf-pb1");
    expect(byId.get("leaf-sep")!.continues).toBeNull();

    // Old cached layout JSON lacking `continues`, `marker`, `marker_color`, `marker_ink`, and `translation` parses with nulls.
    const legacyJson = JSON.parse(JSON.stringify(p1)) as {
      groups: { items: Record<string, unknown>[] }[];
    };
    for (const g of legacyJson.groups) {
      for (const it of g.items) {
        delete it.continues;
        delete it.marker;
        delete it.marker_color;
        delete it.marker_ink;
        delete it.translation;
      }
    }
    const parsedLegacy = parseTranslatedPageLayoutPage(legacyJson);
    for (const g of parsedLegacy.groups) {
      for (const it of g.items) {
        expect(it.continues).toBeNull();
        expect(it.marker).toBeNull();
        expect(it.marker_color).toBeNull();
        expect(it.marker_ink).toBeNull();
        expect(it.translation).toBeUndefined();
      }
    }
  });

  it("extracts hanging bullet and numbered markers from PDF even when omitted in parsed text, and ignores first-line-indented body paragraphs", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-marker-");
    const pdfPath = join(dir, "markers.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-markers.js");
    // 1) Bullet list item whose parsed source omits the bullet (`•` = WinAnsi \225)
    // 2) Multi-line numbered list item `1.` with hanging indent
    // 3) Single-line bracketed/parenthesized item `[3]`
    // 4) First-line-indented body paragraph (`first_x > hang_x`) — must have marker=null
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var resources = doc.addObject({ Font: { F1: font } });
var content = [
  "BT /F1 10 Tf",
  "1 0 0 1 54 700 Tm <95> Tj",
  "1 0 0 1 68 700 Tm (Streamlined synthesis of anabasine under mild visible light) Tj",
  "1 0 0 1 54 676 Tm (1.) Tj",
  "1 0 0 1 68 676 Tm (First enumerated requirement describing the catalytic cycle in) Tj",
  "1 0 0 1 68 664 Tm (detail across multiple solvent systems.) Tj",
  "1 0 0 1 54 644 Tm ([3]) Tj",
  "1 0 0 1 74 644 Tm (Reference-style bracketed note with hanging indent.) Tj",
  "1 0 0 1 72 612 Tm (This ordinary body paragraph starts with a first-line indent so) Tj",
  "1 0 0 1 54 600 Tm (continuation lines sit further left than the opening line.) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-bullet-missing",
            type: "list",
            role: "body",
            region: [80, 100, 620, 135],
            // Parsed text omitted the leading bullet!
            source:
              "Streamlined synthesis of anabasine under mild visible light",
            translated: true,
          },
          {
            leaf_id: "leaf-num-hang",
            type: "list",
            role: "body",
            region: [80, 138, 620, 175],
            source:
              "1. First enumerated requirement describing the catalytic cycle in detail across multiple solvent systems.",
            translated: true,
          },
          {
            leaf_id: "leaf-bracket-hang",
            type: "footnote",
            role: "body",
            region: [80, 178, 620, 205],
            source: "[3] Reference-style bracketed note with hanging indent.",
            translated: true,
          },
          {
            leaf_id: "leaf-body-indent",
            type: "text",
            role: "body",
            region: [80, 215, 620, 260],
            source:
              "This ordinary body paragraph starts with a first-line indent so continuation lines sit further left than the opening line.",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("marker-pdf"),
      shaHex("marker-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);
    expect(result.layout.rule_version).toBe("translated-page-v6");

    const byId = new Map(
      p1.groups.flatMap((g) => g.items).map((it) => [it.leaf_id, it]),
    );
    const bulletItem = byId.get("leaf-bullet-missing")!;
    expect(bulletItem.first_x).toBeLessThan(bulletItem.hang_x);
    expect(bulletItem.marker).toBe("•");

    const numItem = byId.get("leaf-num-hang")!;
    expect(numItem.first_x).toBeLessThan(numItem.hang_x);
    expect(numItem.marker).toBe("1.");

    const bracketItem = byId.get("leaf-bracket-hang")!;
    expect(bracketItem.first_x).toBeLessThan(bracketItem.hang_x);
    expect(bracketItem.marker).toBe("[3]");

    const bodyItem = byId.get("leaf-body-indent")!;
    expect(bodyItem.first_x).toBeGreaterThan(bodyItem.hang_x);
    expect(bodyItem.marker).toBeNull();

    // Round-trip contract parsing preserves marker.
    const parsed = parseTranslatedPageLayoutPage(
      JSON.parse(JSON.stringify(p1)),
    );
    const parsedById = new Map(
      parsed.groups.flatMap((g) => g.items).map((it) => [it.leaf_id, it]),
    );
    expect(parsedById.get("leaf-bullet-missing")!.marker).toBe("•");
    expect(parsedById.get("leaf-num-hang")!.marker).toBe("1.");
    expect(parsedById.get("leaf-bracket-hang")!.marker).toBe("[3]");
    expect(parsedById.get("leaf-body-indent")!.marker).toBeNull();
  });

  it("measures marker_ink for single-symbol bullets within 0.3pt of known glyph ink size, keeps marker_color only when differing, and leaves enumerators and invisible glyphs null", async () => {
    const runtime = await resolveMupdfRuntime();
    if (!runtime) throw new Error("bundled MuPDF runtime not found");

    const dir = await makeTempDir("sciretriever-tpage-marker-ink-");
    const pdfPath = join(dir, "marker-ink.pdf");
    const cleanPdfPath = join(dir, "clean.pdf");
    const scriptPath = join(dir, "mk-marker-ink.js");
    // Build a Type3 font whose glyph code 0x01 maps to U+25A0 ("■") and draws
    // an exact 600x600 design-unit filled square inside an 800-wide advance box.
    // At 10 Tf (FontMatrix 0.001), its exact ink box is 6.00pt x 6.00pt.
    // 1) Blue Type3 "■" (`#0066cc`) + black body -> marker_color="#0066cc", marker_ink ≈ 6.0 x 6.0 pt
    // 2) Black Helvetica "•" + black body -> marker_color=null, marker_ink non-null & smaller than 6pt
    // 3) Black multi-char enumerator "(A)" + black body -> marker_color=null, marker_ink=null
    // 4) White invisible Type3 "■" on white background -> marker_ink=null (no ink pixels)
    const script = `
var doc = new PDFDocument();
var font = doc.addSimpleFont(new Font("Helvetica"));
var sqProc = doc.addStream("800 0 100 100 700 700 d1 100 100 600 600 re f", {});
var toUnicode = doc.addStream([
  "/CIDInit /ProcSet findresource begin",
  "12 dict begin",
  "begincmap",
  "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
  "/CMapName /SquareCMap def",
  "/CMapType 2 def",
  "1 begincodespacerange <01> <01> endcodespacerange",
  "1 beginbfchar <01> <25A0> endbfchar",
  "endcmap",
  "CMapName currentdict /CMap defineresource pop",
  "end end"
].join("\\n"), {});
var sqFont = doc.addObject({
  Type: "Font",
  Subtype: "Type3",
  FontBBox: [0, 0, 800, 800],
  FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
  CharProcs: { sq: sqProc },
  Encoding: { Type: "Encoding", Differences: [1, "sq"] },
  FirstChar: 1,
  LastChar: 1,
  Widths: [800],
  ToUnicode: toUnicode
});
var resources = doc.addObject({ Font: { F1: font, F2: sqFont } });
var content = [
  "BT",
  "0 0.4 0.8 rg /F2 10 Tf 1 0 0 1 54 700 Tm <01> Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 72 700 Tm (Blue square bullet with exact six point ink dimensions) Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 54 676 Tm <95> Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 72 676 Tm (Same color bullet whose marker_color must remain null) Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 54 652 Tm ((A)) Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 76 652 Tm (Enumerated item spanning multiple characters in the hanging column) Tj",
  "1 1 1 rg /F2 10 Tf 1 0 0 1 54 628 Tm <01> Tj",
  "0 0 0 rg /F1 10 Tf 1 0 0 1 72 628 Tm (Invisible white bullet produces no ink pixels against white background) Tj",
  "ET"
].join("\\n");
var page = doc.addPage([0, 0, 612, 792], 0, resources, content);
doc.insertPage(-1, page);
doc.save(scriptArgs[0], "compress");
`;
    await writeFile(scriptPath, script, "utf8");
    await runMutool(runtime, ["run", scriptPath, pdfPath]);

    const blocksByPage = new Map<number, readonly TranslatedPageSourceBlock[]>([
      [
        0,
        [
          {
            leaf_id: "leaf-blue-square",
            type: "list",
            role: "body",
            region: [80, 100, 620, 130],
            source: "Blue square bullet with exact six point ink dimensions",
            translated: true,
          },
          {
            leaf_id: "leaf-black-bullet",
            type: "list",
            role: "body",
            region: [80, 132, 620, 160],
            source: "Same color bullet whose marker_color must remain null",
            translated: true,
          },
          {
            leaf_id: "leaf-enum-same",
            type: "list",
            role: "body",
            region: [80, 162, 620, 195],
            source:
              "(A) Enumerated item spanning multiple characters in the hanging column",
            translated: true,
          },
          {
            leaf_id: "leaf-invisible-bullet",
            type: "list",
            role: "body",
            region: [80, 196, 620, 225],
            source:
              "Invisible white bullet produces no ink pixels against white background",
            translated: true,
          },
        ],
      ],
    ]);

    const key = computeTranslatedPageKey(
      shaHex("marker-ink-pdf"),
      shaHex("marker-ink-tr"),
    );
    const result = await buildTranslatedPageArtifacts({
      key,
      pdfPath,
      outPdfPath: cleanPdfPath,
      blocksByPage,
      runtime,
    });

    const p1 = result.layout.pages[0]!;
    expect(p1.status).toBe("ok");
    expect(p1.unplaced).toEqual([]);
    expect(result.reports[0]!.residue).toBe(0);
    expect(result.reports[0]!.lost).toBe(0);
    expect(result.layout.rule_version).toBe("translated-page-v6");

    const byId = new Map(
      p1.groups.flatMap((g) => g.items).map((it) => [it.leaf_id, it]),
    );

    const blueSquare = byId.get("leaf-blue-square")!;
    expect(blueSquare.color).toBe("#000000");
    expect(blueSquare.marker).toBe("■");
    expect(blueSquare.marker_color).toBe("#0066cc");
    expect(blueSquare.marker_ink).not.toBeNull();
    expect(Math.abs(blueSquare.marker_ink!.width - 6.0)).toBeLessThanOrEqual(
      0.3,
    );
    expect(Math.abs(blueSquare.marker_ink!.height - 6.0)).toBeLessThanOrEqual(
      0.3,
    );

    const blackBullet = byId.get("leaf-black-bullet")!;
    expect(blackBullet.color).toBe("#000000");
    expect(blackBullet.marker).toBe("•");
    expect(blackBullet.marker_color).toBeNull();
    expect(blackBullet.marker_ink).not.toBeNull();
    expect(blackBullet.marker_ink!.width).toBeGreaterThan(1.5);
    expect(blackBullet.marker_ink!.height).toBeGreaterThan(1.5);
    expect(blackBullet.marker_ink!.height).toBeLessThan(6.0);

    const enumItem = byId.get("leaf-enum-same")!;
    expect(enumItem.color).toBe("#000000");
    expect(enumItem.marker).toBe("(A)");
    expect(enumItem.marker_color).toBeNull();
    expect(enumItem.marker_ink).toBeNull();

    const invisibleBullet = byId.get("leaf-invisible-bullet")!;
    expect(invisibleBullet.marker).toBe("■");
    expect(invisibleBullet.marker_ink).toBeNull();

    // Round-trip contract parsing preserves marker_color and marker_ink.
    const parsed = parseTranslatedPageLayoutPage(
      JSON.parse(JSON.stringify(p1)),
    );
    const parsedById = new Map(
      parsed.groups.flatMap((g) => g.items).map((it) => [it.leaf_id, it]),
    );
    expect(parsedById.get("leaf-blue-square")!.marker_color).toBe("#0066cc");
    expect(parsedById.get("leaf-blue-square")!.marker_ink).toEqual(
      blueSquare.marker_ink,
    );
    expect(parsedById.get("leaf-black-bullet")!.marker_color).toBeNull();
    expect(parsedById.get("leaf-black-bullet")!.marker_ink).toEqual(
      blackBullet.marker_ink,
    );
    expect(parsedById.get("leaf-enum-same")!.marker_color).toBeNull();
    expect(parsedById.get("leaf-enum-same")!.marker_ink).toBeNull();
    expect(parsedById.get("leaf-invisible-bullet")!.marker_ink).toBeNull();
  });
});
