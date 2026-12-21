import { describe, expect, it } from "vitest";
import {
  parseLiteratureSearchItem,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { rowMenuItems } from "../src/app/features/library/row-actions.js";
import { runBlocked } from "../src/app/features/library/row-actions.js";
import {
  materialShortfall,
  organizingWords,
} from "../src/app/features/bibliography/material-level.js";

/**
 * A paper's own menu for the material it has (review 2026-12-18, 2-B2,
 * 2-B8, 2-D8).
 */
function paper(
  status: string,
  extra: Record<string, unknown> = {},
): LiteratureSearchItem {
  return parseLiteratureSearchItem({
    literature: {
      ...FIXTURE_LITERATURE,
      literature_id: "00000000-0000-4000-8000-000000000001",
      meta_literature_id: "00000000-0000-4000-8000-000000000101",
      status,
    },
    metadata_revision: 1,
    metadata_sha256: "a".repeat(64),
    material_level: "none",
    missing_step: status === "UNREVIEWED" ? "primary-pdf" : null,
    needs_manual_pdf: false,
    ...extra,
  });
}
/** The material group: what is offered, in order, and why one waits. */
const material = (item: LiteratureSearchItem) =>
  rowMenuItems(item, () => undefined, null)
    .filter((o) =>
      ["acquire", "upload", "archive", "run", "recognize"].includes(o.id),
    )
    .map((o) => [o.label, o.disabled ? (o.description ?? "") : null]);

describe("a paper's menu (row-actions)", () => {
  it("offers getting a PDF, then uploading one", () => {
    expect(material(paper("UNREVIEWED"))).toEqual([
      ["获取 PDF", null],
      ["上传 PDF…", null],
      ["解析全文", "尚无 PDF，无法解析全文"],
      ["运行算子…", "尚无全文，无法运行算子"],
    ]);
  });
  it("puts uploading first once the automatic routes found none, and tries again by name (2-B8, 2-D8)", () => {
    expect(material(paper("UNREVIEWED", { needs_manual_pdf: true }))).toEqual([
      ["上传 PDF…", null],
      ["重新获取 PDF", null],
      ["解析全文", "尚无 PDF，无法解析全文"],
      ["运行算子…", "尚无全文，无法运行算子"],
    ]);
  });
  it("leaves a software item without a PDF to get or upload", () => {
    expect(
      material(paper("UNREVIEWED", { software: true })).map(([l]) => l),
    ).toEqual(["解析全文", "运行算子…"]);
  });
  it("lets a paper with any full text run an operator, which then says what it needs (ADR 0086 §2)", () => {
    const draft = paper("ASSET_READY", {
      text_level: "draft",
      material_level: "text",
    });
    expect(runBlocked(draft)).toBe(null);
    expect(material(draft).at(-1)).toEqual(["运行算子…", null]);
    expect(
      runBlocked(paper("ASSET_READY", { material_level: "original" })),
    ).toBe("尚无全文，无法运行算子");
    // Proofread with its tags still missing: organizing does not block.
    expect(
      runBlocked(
        paper("ASSET_READY", {
          text_level: "proofread",
          material_level: "proofread",
          missing_step: "tags",
        }),
      ),
    ).toBe(null);
    expect(
      runBlocked(
        paper("READY", {
          text_level: "proofread",
          material_level: "proofread",
        }),
      ),
    ).toBe(null);
  });
  it("words an operator's shortfall by the level it needs and the paper's level", () => {
    expect(materialShortfall("proofread", "text")).toBe(
      "本算子需要已校对的全文；目前只有未校对的全文",
    );
    expect(materialShortfall("text", "original")).toBe(
      "本算子需要全文；目前只有 PDF，尚无全文",
    );
    expect(materialShortfall("proofread", "none")).toBe(
      "本算子需要已校对的全文；目前只有书目",
    );
  });
  it("words how organizing stands beside the paper's level", () => {
    expect(
      organizingWords(
        paper("ASSET_READY", { text_level: "proofread", missing_step: "tags" }),
      ),
    ).toBe("标签待补");
    expect(
      organizingWords(paper("ARCHIVING", { text_level: "proofread" })),
    ).toBe("正在解析全文");
    // Waiting for 解析全文: the level says it already.
    expect(
      organizingWords(
        paper("ASSET_READY", { text_level: "draft", material_level: "text" }),
      ),
    ).toBe(null);
    // Proofread and not yet READY: organizing is unfinished.
    expect(
      organizingWords(
        paper("ASSET_READY", {
          text_level: "proofread",
          material_level: "proofread",
        }),
      ),
    ).toBe("整理未完成");
    expect(organizingWords(paper("READY", { text_level: "proofread" }))).toBe(
      null,
    );
  });
});
