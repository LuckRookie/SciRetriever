import { crc32 as nativeCrc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseRawBlocksV1, RAW_PARSE_PROFILES } from "@sciretriever/contracts";
import { convertMinerURawArchive } from "../src/parsing/backends/mineru/archive.js";
import { convertMinerUContentList } from "../src/parsing/backends/mineru/content-list.js";
import {
  mineruRequestFields,
  MINERU_REQUEST_FIELDS,
} from "../src/parsing/backends/mineru/profile.js";
import { rawParseArchive } from "./raw-parse-fixture.js";

const options = {
  source_asset_id: "00000000-0000-0000-0000-000000000997",
  source_sha256: "a".repeat(64),
  model_identity: "synthetic",
};
const s = (content: string) => [{ type: "text", content }];
describe("MinerU raw archive admission", () => {
  it("retains fixed VLM requests and selects the documented pipeline request fields", () => {
    expect(mineruRequestFields("vlm-engine")).toEqual(MINERU_REQUEST_FIELDS);
    expect(Object.fromEntries(mineruRequestFields("pipeline"))).toMatchObject({
      backend: "pipeline",
      lang_list: "ch",
      parse_method: "auto",
      formula_enable: "true",
      table_enable: "true",
      return_content_list: "true",
      return_middle_json: "true",
    });
    expect(
      Object.fromEntries(mineruRequestFields("pipeline")),
    ).not.toHaveProperty("image_analysis");
  });
  it.each(RAW_PARSE_PROFILES)(
    "publishes only declared artifacts from %s with deterministic identity",
    async (profile) => {
      const bytes = rawParseArchive(profile);
      const output = await convertMinerURawArchive(bytes, {
        ...options,
        profile,
      });
      const again = await convertMinerURawArchive(bytes, {
        ...options,
        profile,
      });
      expect(again.result).toEqual(output.result);
      expect(output.result).toMatchObject({
        profile,
        page_count: 1,
        page_sizes: [[595, 842]],
      });
      expect(output.result.parser_version).toContain(profile);
      expect(
        parseRawBlocksV1(
          JSON.parse(Buffer.from(output.blocks.bytes).toString()),
          [],
        ).blocks,
      ).toHaveLength(2);
      expect(output.resources).toEqual([]);
      expect(Object.keys(output).sort()).toEqual([
        "blocks",
        "markdown",
        "private_content_list",
        "resources",
        "result",
      ]);
      expect(
        Buffer.from(output.private_content_list.bytes).toString(),
      ).toContain("paragraph_content");
    },
  );
  it.each(RAW_PARSE_PROFILES)(
    "rejects missing v2, wrong backend, wrong page count and invalid page sizes for %s",
    async (profile) => {
      for (const variant of [
        { omitV2: true },
        { backend: "unrecognized" },
        { pageSizes: [0, 842] },
        { blocks: [[], []] },
      ]) {
        await expect(
          convertMinerURawArchive(rawParseArchive(profile, variant), {
            ...options,
            profile,
          }),
        ).rejects.toThrow();
      }
      await expect(
        convertMinerURawArchive(rawParseArchive(profile), {
          ...options,
          profile,
          page_count: 2,
        }),
      ).rejects.toThrow();
      const other = profile === "pipeline" ? "vlm-engine" : "pipeline";
      await expect(
        convertMinerURawArchive(rawParseArchive(profile), {
          ...options,
          profile: other,
        }),
      ).rejects.toMatchObject({ code: "parser-structure" });
    },
  );
  it("keeps a block-only image and rejects unprovided or escaping image bytes", async () => {
    const blocks = [
      [
        {
          type: "image",
          bbox: [0, 0, 100, 100],
          content: {
            image_source: { path: "images/a.jpg" },
            image_caption: s("Scheme 1"),
            image_footnote: [],
          },
        },
      ],
    ];
    const resources = [
      { name: "images/a.jpg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
    ];
    const output = await convertMinerURawArchive(
      rawParseArchive("pipeline", { blocks, resources }),
      { ...options, profile: "pipeline" },
    );
    expect(output.resources.map((r) => r.reference)).toEqual(["images/a.jpg"]);
    const parsed = parseRawBlocksV1(
      JSON.parse(Buffer.from(output.blocks.bytes).toString()),
      ["images/a.jpg"],
    );
    expect(parsed.blocks.map((b) => b.type)).toEqual(["image", "caption"]);
    expect(parsed.blocks[1]?.text).toBe("Scheme 1");
    await expect(
      convertMinerURawArchive(rawParseArchive("pipeline", { blocks }), {
        ...options,
        profile: "pipeline",
      }),
    ).rejects.toThrow();
    blocks[0]![0]!.content.image_source.path = "../outside.jpg";
    await expect(
      convertMinerURawArchive(
        rawParseArchive("pipeline", { blocks, resources }),
        { ...options, profile: "pipeline" },
      ),
    ).rejects.toThrow();
  });
  it.each([
    ["title", { level: 2, title_content: s("Heading") }, "title"],
    ["paragraph", { paragraph_content: s("Text") }, "text"],
    ["page_header", { page_header_content: s("Header") }, "header"],
    ["page_footer", { page_footer_content: s("Footer") }, "footer"],
    ["page_number", { page_number_content: s("1") }, "page-number"],
    ["page_aside_text", { page_aside_text_content: s("Aside") }, "aside"],
    ["page_footnote", { page_footnote_content: s("Footnote") }, "footnote"],
    [
      "equation_interline",
      {
        math_content: "E=mc^2",
        math_type: "latex",
        image_source: { path: "" },
      },
      "equation",
    ],
    ["image", { content: "Description", image_source: { path: "" } }, "image"],
    ["chart", { content: "Chart", image_source: { path: "" } }, "image"],
    [
      "table",
      {
        html: "<table><tr><td>67%</td></tr></table>",
        image_source: { path: "" },
      },
      "table",
    ],
    ["code", { code_content: s("print(1)") }, "text"],
    ["algorithm", { algorithm_content: s("Algorithm") }, "text"],
    [
      "index",
      {
        list_type: "text_list",
        list_items: [{ item_type: "text", item_content: s("Entry") }],
      },
      "list",
    ],
    [
      "list",
      {
        list_type: "text_list",
        list_items: [{ item_type: "text", item_content: s("Entry") }],
      },
      "list",
    ],
    [
      "list",
      {
        list_type: "reference_list",
        list_items: [{ item_type: "text", item_content: s("Citation") }],
      },
      "reference",
    ],
  ] as const)(
    "maps the upstream %s element to its neutral type",
    (type, content, expected) => {
      const result = convertMinerUContentList(
        [[{ type, content, bbox: [1, 2, 3, 4] }]],
        1,
      );
      expect(result.blocks.blocks[0]).toMatchObject({
        type: expected,
        source_type: type,
        page: 0,
        index: 0,
        bbox: [1, 2, 3, 4],
      });
    },
  );
  it("reports an unknown type without leaking untrusted text and never silently drops it", () => {
    for (const type of ["future_type", "untrusted\nprivate text"]) {
      try {
        convertMinerUContentList(
          [[{ type, content: {}, bbox: [0, 0, 1, 1] }]],
          1,
        );
        throw new Error("Expected refusal");
      } catch (error) {
        expect(error).toMatchObject({
          code: "parser-structure",
          source_type: type === "future_type" ? type : undefined,
        });
        expect(String(error)).not.toContain(type);
      }
    }
  });
});

it.each(["table", "equation_interline"])(
  "preserves %s without inventing a raster for MinerU's empty-crop sentinel",
  (type) => {
    const result = convertMinerUContentList(
      [
        [
          {
            type,
            bbox: [0, 0, 100, 100],
            content: {
              image_source: { path: "images/" },
              ...(type === "table"
                ? { html: "<table><tr><td>67%</td></tr></table>" }
                : { math_type: "latex", math_content: "E=mc^2" }),
            },
          },
        ],
      ],
      1,
    );
    expect(result.references).toEqual([]);
    expect(result.blocks.blocks[0]!.image_ref).toBeNull();
    expect(
      type === "table"
        ? result.blocks.blocks[0]!.html
        : result.blocks.blocks[0]!.text,
    ).toContain(type === "table" ? "67%" : "E=mc^2");
  },
);

function buildRawZip(
  files: readonly {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly compress?: boolean;
    readonly overrideCrc?: number;
    readonly overrideSize?: number;
  }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.bytes);
    const compress = file.compress !== false;
    const compressed = compress ? deflateRawSync(data, { level: 1 }) : data;
    const method = compress ? 8 : 0;
    const crc = (file.overrideCrc ?? nativeCrc32(data)) >>> 0;
    const declaredSize = file.overrideSize ?? data.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

describe("MinerU archive non-blocking extraction and bounds", () => {
  it("rejects CRC32 mismatch and oversized archive/entry/JSON payloads with parser-structure", async () => {
    const validMiddle = Buffer.from(
      JSON.stringify({
        _backend: "pipeline",
        pdf_info: [{ page_idx: 0, page_size: [595, 842] }],
      }),
    );
    const validContentList = Buffer.from(
      JSON.stringify([
        [
          {
            type: "paragraph",
            bbox: [10, 10, 200, 30],
            content: { paragraph_content: s("Hello") },
          },
        ],
      ]),
    );
    const validMarkdown = Buffer.from("# Hello\n");

    // 1. CRC mismatch (deflated and stored).
    for (const compress of [true, false]) {
      const badCrcZip = buildRawZip([
        {
          name: "doc/p_middle.json",
          bytes: validMiddle,
          compress,
          overrideCrc: (nativeCrc32(validMiddle) ^ 0xdeadbeef) >>> 0,
        },
        {
          name: "doc/p_content_list_v2.json",
          bytes: validContentList,
          compress,
        },
        { name: "doc/p.md", bytes: validMarkdown, compress },
      ]);
      await expect(
        convertMinerURawArchive(badCrcZip, { ...options, profile: "pipeline" }),
      ).rejects.toMatchObject({ code: "parser-structure" });
    }

    // 2. Entry exceeding 32 MiB single-entry bound.
    const oversizedEntryZip = buildRawZip([
      {
        name: "doc/p_middle.json",
        bytes: validMiddle,
        overrideSize: 33 * 1024 * 1024,
      },
      { name: "doc/p_content_list_v2.json", bytes: validContentList },
      { name: "doc/p.md", bytes: validMarkdown },
    ]);
    await expect(
      convertMinerURawArchive(oversizedEntryZip, {
        ...options,
        profile: "pipeline",
      }),
    ).rejects.toMatchObject({ code: "parser-structure" });

    // 3. Archive exceeding 64 MiB bound.
    await expect(
      convertMinerURawArchive(new Uint8Array(64 * 1024 * 1024 + 1), {
        ...options,
        profile: "pipeline",
      }),
    ).rejects.toMatchObject({ code: "parser-structure" });

    // 4. JSON entry exceeding 16 MiB strictJson limit.
    const bigPad = "x".repeat(16 * 1024 * 1024);
    const oversizedJsonZip = buildRawZip([
      {
        name: "doc/p_middle.json",
        bytes: Buffer.from(
          JSON.stringify({
            _backend: "pipeline",
            pdf_info: [{ page_idx: 0, page_size: [595, 842], pad: bigPad }],
          }),
        ),
      },
      { name: "doc/p_content_list_v2.json", bytes: validContentList },
      { name: "doc/p.md", bytes: validMarkdown },
    ]);
    await expect(
      convertMinerURawArchive(oversizedJsonZip, {
        ...options,
        profile: "pipeline",
      }),
    ).rejects.toMatchObject({ code: "parser-structure" });

    // 5. Unknown block source_type still propagates across the worker boundary.
    const unknownBlockZip = buildRawZip([
      { name: "doc/p_middle.json", bytes: validMiddle },
      {
        name: "doc/p_content_list_v2.json",
        bytes: Buffer.from(
          JSON.stringify([
            [{ type: "future_type", content: {}, bbox: [0, 0, 10, 10] }],
          ]),
        ),
      },
      { name: "doc/p.md", bytes: validMarkdown },
    ]);
    await expect(
      convertMinerURawArchive(unknownBlockZip, {
        ...options,
        profile: "pipeline",
      }),
    ).rejects.toMatchObject({
      code: "parser-structure",
      source_type: "future_type",
    });
  }, 20_000);

  it("keeps a 10ms timer ticking while converting a large synthetic MinerU archive", async () => {
    const pageCount = 40;
    const middlePages = [];
    const lineStub =
      "Synthetic MinerU layout span text for timer responsiveness 0123456789 ".repeat(
        4,
      );
    for (let p = 0; p < pageCount; p++) {
      const blocks = [];
      for (let b = 0; b < 320; b++) {
        blocks.push({
          bbox: [10, b * 2, 580, b * 2 + 12],
          type: "text",
          lines: [
            {
              bbox: [10, b * 2, 580, b * 2 + 12],
              spans: [{ content: lineStub, type: "text", score: 0.99 }],
            },
          ],
        });
      }
      middlePages.push({
        page_idx: p,
        page_size: [595, 842],
        para_blocks: blocks,
      });
    }
    const middleBytes = Buffer.from(
      JSON.stringify({ _backend: "pipeline", pdf_info: middlePages }),
    );

    const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");
    const resources: { readonly name: string; readonly bytes: Buffer }[] = [];
    const mdLines = ["# Large Synthetic Document"];
    for (let img = 0; img < 20; img++) {
      const buf = Buffer.alloc(1_500_000, (img + 1) & 0xff);
      pngHeader.copy(buf, 0);
      for (let off = 8; off < buf.length; off += 64) {
        buf[off] = (off * 31 + img * 17) & 0xff;
        buf[off + 1] = ((off >>> 6) * 13 + img) & 0xff;
      }
      resources.push({ name: `doc/images/fig-${img}.png`, bytes: buf });
      mdLines.push(`![Figure ${img}](images/fig-${img}.png)`);
    }

    const contentList = [];
    for (let p = 0; p < pageCount; p++) {
      const pageBlocks: Record<string, unknown>[] = [];
      if (p < 20) {
        pageBlocks.push({
          type: "image",
          bbox: [50, 50, 500, 300],
          content: {
            image_source: { path: `images/fig-${p}.png` },
            image_caption: s(`Figure ${p} caption text.`),
            image_footnote: [],
          },
        });
      }
      for (let b = 0; b < 180; b++) {
        pageBlocks.push({
          type: "paragraph",
          bbox: [20, 100 + b * 3, 570, 102 + b * 3],
          content: {
            paragraph_content: s(
              `Page ${p} paragraph ${b}: Synthetic scientific text body with citations [1,2,3].`,
            ),
          },
        });
      }
      contentList.push(pageBlocks);
      mdLines.push(`## Page ${p}\n\nParagraph text for page ${p}.`);
    }
    const privateBytes = Buffer.from(JSON.stringify(contentList));
    const markdownBytes = Buffer.from(mdLines.join("\n\n"));

    const largeArchive = buildRawZip([
      { name: "doc/paper_middle.json", bytes: middleBytes },
      { name: "doc/paper_content_list_v2.json", bytes: privateBytes },
      { name: "doc/paper.md", bytes: markdownBytes },
      ...resources,
    ]);

    let ticks = 0;
    let lastTick = performance.now();
    let maxGapMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const gap = now - lastTick;
      if (gap > maxGapMs) maxGapMs = gap;
      lastTick = now;
      ticks++;
    }, 10);

    try {
      const out = await convertMinerURawArchive(largeArchive, {
        ...options,
        profile: "pipeline",
      });
      expect(out.result.page_count).toBe(pageCount);
      expect(out.resources).toHaveLength(20);
      expect(ticks).toBeGreaterThanOrEqual(10);
      // Main loop stayed responsive (no multi-hundred-millisecond synchronous stall).
      expect(maxGapMs).toBeLessThan(200);
    } finally {
      clearInterval(timer);
    }
  }, 30_000);
});
