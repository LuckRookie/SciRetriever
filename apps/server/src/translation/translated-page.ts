import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TRANSLATED_PAGE_CACHE_LIMIT,
  TRANSLATED_PAGE_RULE_VERSION,
  TranslationInputError,
  isTranslatedPageKey,
  isTranslationLanguage,
  parseDocumentTranslationFile,
  parseProofreadBlocksV1,
  parseTranslatedPageLayout,
  parseTranslatedPageLayoutPage,
  type ArrangementSnapshot,
  type DocumentRef,
  type DocumentTranslationFile,
  type TranslatedPageBox,
  type TranslatedPageLayout,
  type TranslatedPageLayoutPage,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { isArrangedBuilder } from "../archive/render.js";
import type { DocumentReadService } from "../document/read.js";
import { resolveMupdfRuntime, type MupdfRuntime } from "../proofread/mupdf.js";
import type { SqliteArchiveTextStorage } from "../storage/archive-text.js";
import type { SqliteProofreadStorage } from "../storage/proofread.js";
import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import {
  TRANSLATED_UNIT_TYPES,
  type DocumentTranslationStore,
} from "./document.js";
import { splitTranslation } from "./fulltext.js";
import {
  planPageLayout,
  type PageLayoutPlan,
  type TranslatedPageSourceBlock,
} from "./translated-page-layout.js";
import {
  extractPdfGeometry,
  redactAndVerifyPages,
  redactAndVerifyPdf,
  type MarkerInkProbe,
  type MeasuredMarkerInk,
  type RedactionPageReport,
} from "./translated-page-mupdf.js";

const DOC_VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const KEPT_ROLES: ReadonlySet<string> = new Set(["references", "authors"]);
const MAX_PDF_BYTES = 256 * 1024 * 1024;
/** Number of pages generated per window on a cache miss: requested page + next 3 pages (spec 9.10). */
export const TRANSLATED_PAGE_WINDOW_SIZE = 4;

export function parseTranslatedPagesParam(value: string): {
  readonly start: number;
  readonly end: number;
} {
  const m = /^([1-9]\d{0,4})(?:-([1-9]\d{0,4}))?$/u.exec(value);
  if (!m) throw new TranslationInputError();
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end > 20_000 ||
    start > end
  )
    throw new TranslationInputError();
  return { start, end };
}

export function parseTranslatedSinglePageParam(value: string): number {
  if (!/^[1-9]\d{0,4}$/u.test(value)) throw new TranslationInputError();
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 20_000)
    throw new TranslationInputError();
  return n;
}

export class TranslatedPageUnavailableError extends Error {
  readonly code = "translated-page-unavailable" as const;
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`translated-page-unavailable: ${reason}`, options);
    this.name = "TranslatedPageUnavailableError";
  }
}

/** Deterministic cache key: SHA-256 of primary PDF sha256, translation sha256, and rule version. */
export function computeTranslatedPageKey(
  primaryPdfSha256: string,
  translationSha256: string,
  ruleVersion: string = TRANSLATED_PAGE_RULE_VERSION,
): string {
  return createHash("sha256")
    .update(`${primaryPdfSha256}\0${translationSha256}\0${ruleVersion}`, "utf8")
    .digest("hex");
}

export interface BuildTranslatedPageResult {
  readonly layout: TranslatedPageLayout;
  readonly reports: readonly RedactionPageReport[];
  readonly plans: readonly PageLayoutPlan[];
}

function assembleLayoutPage(
  plan: PageLayoutPlan,
  report: RedactionPageReport | undefined,
  blocks: readonly TranslatedPageSourceBlock[],
  measuredInks: readonly MeasuredMarkerInk[] | undefined,
): TranslatedPageLayoutPage {
  const pageNumber = plan.page_index + 1;
  const allTranslatedIds = blocks
    .filter((b) => b.translated)
    .map((b) => b.leaf_id);

  if (!report || report.status === "no-text-layer") {
    return {
      page: pageNumber,
      status: "no-text-layer",
      reason: report?.reason ?? "no-text-layer",
      size: plan.size,
      body_font_size: 0,
      groups: [],
      unplaced: allTranslatedIds,
    };
  }

  if (report.status === "verify-failed") {
    return {
      page: pageNumber,
      status: "verify-failed",
      reason: report.reason ?? "verify-failed",
      size: plan.size,
      body_font_size: plan.body_font_size,
      groups: [],
      unplaced: allTranslatedIds,
    };
  }

  let groups = plan.groups;
  if (measuredInks?.length) {
    const byPos = new Map<string, MeasuredMarkerInk["ink"]>();
    for (const m of measuredInks) {
      byPos.set(`${m.group_index}:${m.item_index}`, m.ink);
    }
    groups = plan.groups.map((g, gi) => ({
      ...g,
      items: g.items.map((it, ii) => {
        const key = `${gi}:${ii}`;
        return byPos.has(key) ? { ...it, marker_ink: byPos.get(key)! } : it;
      }),
    }));
  }

  return {
    page: pageNumber,
    status: "ok",
    reason: null,
    size: plan.size,
    body_font_size: plan.body_font_size,
    groups,
    unplaced: plan.unplaced,
  };
}

export interface BuildTranslatedPageWindowResult {
  readonly page_count: number;
  readonly pages: readonly TranslatedPageLayoutPage[];
  readonly pdfPathsByPage: ReadonlyMap<number, string>;
  readonly reports: readonly RedactionPageReport[];
  readonly plans: readonly PageLayoutPlan[];
}

/**
 * Generate translated-page layout geometry and per-page single-page clean PDFs
 * for a window of 0-based `pageIndices` (spec 9.10 v3).
 */
export async function buildTranslatedPageWindow(options: {
  readonly pdfPath: string;
  readonly outDir: string;
  readonly pageIndices: readonly number[];
  readonly blocksByPage: ReadonlyMap<
    number,
    readonly TranslatedPageSourceBlock[]
  >;
  readonly runtime: MupdfRuntime;
  readonly signal?: AbortSignal;
}): Promise<BuildTranslatedPageWindowResult> {
  const extracted = await extractPdfGeometry(
    options.pdfPath,
    options.runtime,
    options.signal,
    options.pageIndices,
  );

  const plans: PageLayoutPlan[] = [];
  const rectsByPage = new Map<number, readonly TranslatedPageBox[]>();
  const markerProbesByPage = new Map<number, readonly MarkerInkProbe[]>();
  const validIndices: number[] = [];

  for (const page of extracted.pages) {
    const blocks = options.blocksByPage.get(page.page_index) ?? [];
    const plan = planPageLayout(page, blocks);
    plans.push(plan);
    rectsByPage.set(page.page_index, plan.redact_rects);
    if (plan.marker_probes.length) {
      markerProbesByPage.set(page.page_index, plan.marker_probes);
    }
    validIndices.push(page.page_index);
  }

  if (!validIndices.length) {
    return {
      page_count: extracted.page_count,
      pages: [],
      pdfPathsByPage: new Map(),
      reports: [],
      plans: [],
    };
  }

  const verified = await redactAndVerifyPages(
    options.pdfPath,
    options.outDir,
    rectsByPage,
    validIndices,
    options.runtime,
    options.signal,
    markerProbesByPage,
  );

  const reportByPage = new Map<number, RedactionPageReport>();
  for (const r of verified.reports) reportByPage.set(r.page_index, r);

  const pdfPathsByPage = new Map<number, string>();
  const pages = plans.map((plan) => {
    const pageNumber = plan.page_index + 1;
    pdfPathsByPage.set(
      pageNumber,
      join(options.outDir, `page-${pageNumber}.pdf`),
    );
    return assembleLayoutPage(
      plan,
      reportByPage.get(plan.page_index),
      options.blocksByPage.get(plan.page_index) ?? [],
      verified.marker_inks[String(plan.page_index)],
    );
  });

  return {
    page_count: verified.page_count,
    pages,
    pdfPathsByPage,
    reports: verified.reports,
    plans,
  };
}

/**
 * Generate translated-page layout geometry and a glyph-removed clean PDF
 * from a primary PDF and per-page source blocks (ADR 0083, spec 9.10).
 */
export async function buildTranslatedPageArtifacts(options: {
  readonly key: string;
  readonly pdfPath: string;
  readonly outPdfPath: string;
  readonly blocksByPage: ReadonlyMap<
    number,
    readonly TranslatedPageSourceBlock[]
  >;
  readonly runtime: MupdfRuntime;
  readonly ruleVersion?: string;
  readonly signal?: AbortSignal;
}): Promise<BuildTranslatedPageResult> {
  const ruleVersion = options.ruleVersion ?? TRANSLATED_PAGE_RULE_VERSION;
  const extracted = await extractPdfGeometry(
    options.pdfPath,
    options.runtime,
    options.signal,
  );

  const plans: PageLayoutPlan[] = [];
  const rectsByPage = new Map<number, readonly TranslatedPageBox[]>();
  const markerProbesByPage = new Map<number, readonly MarkerInkProbe[]>();

  for (const page of extracted.pages) {
    const blocks = options.blocksByPage.get(page.page_index) ?? [];
    const plan = planPageLayout(page, blocks);
    plans.push(plan);
    rectsByPage.set(page.page_index, plan.redact_rects);
    if (plan.marker_probes.length) {
      markerProbesByPage.set(page.page_index, plan.marker_probes);
    }
  }

  const verified = await redactAndVerifyPdf(
    options.pdfPath,
    options.outPdfPath,
    rectsByPage,
    options.runtime,
    options.signal,
    markerProbesByPage,
  );

  const reportByPage = new Map<number, RedactionPageReport>();
  for (const r of verified.reports) reportByPage.set(r.page_index, r);

  const pages: TranslatedPageLayoutPage[] = plans.map((plan) =>
    assembleLayoutPage(
      plan,
      reportByPage.get(plan.page_index),
      options.blocksByPage.get(plan.page_index) ?? [],
      verified.marker_inks[String(plan.page_index)],
    ),
  );

  return {
    layout: {
      key: options.key,
      rule_version: ruleVersion,
      pages,
    },
    reports: verified.reports,
    plans,
  };
}

export interface TranslatedPageCacheMeta {
  readonly key: string;
  readonly rule_version: string;
  readonly page_count: number;
}

async function atomicWriteFile(
  targetPath: string,
  data: string | Uint8Array,
): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
  try {
    if (typeof data === "string") {
      await writeFile(tmpPath, data, { encoding: "utf8", mode: 0o600 });
    } else {
      await writeFile(tmpPath, data, { mode: 0o600 });
    }
    await rename(tmpPath, targetPath);
  } finally {
    await rm(tmpPath, { force: true });
  }
}

/**
 * Per-library disk LRU cache for translated-page artifacts (`translated-page/<key>/`).
 * Stores per-page pairs (`page-<n>.json` + `page-<n>.pdf`) and `meta.json` (v3),
 * plus optional whole-document `layout.json` + `clean.pdf` for legacy callers.
 * Updates mtime on reads and evicts oldest papers once the count exceeds `limit` (50).
 */
export class TranslatedPageCache {
  private readonly limit: number;

  constructor(
    readonly rootDir: string,
    limit: number = TRANSLATED_PAGE_CACHE_LIMIT,
  ) {
    this.limit = Math.max(1, limit);
  }

  private entryDir(key: string): string {
    return join(this.rootDir, key);
  }

  private async touch(key: string): Promise<void> {
    try {
      const now = new Date();
      await utimes(this.entryDir(key), now, now);
    } catch {
      // Best-effort LRU timestamp update.
    }
  }

  async readMeta(key: string): Promise<TranslatedPageCacheMeta | null> {
    try {
      const raw = await readFile(join(this.entryDir(key), "meta.json"), "utf8");
      const parsed = JSON.parse(raw) as Partial<TranslatedPageCacheMeta>;
      if (
        parsed.key !== key ||
        typeof parsed.rule_version !== "string" ||
        !Number.isSafeInteger(parsed.page_count) ||
        (parsed.page_count ?? -1) < 0
      ) {
        return null;
      }
      return {
        key: parsed.key,
        rule_version: parsed.rule_version,
        page_count: parsed.page_count!,
      };
    } catch {
      return null;
    }
  }

  async readPage(
    key: string,
    pageNum: number,
  ): Promise<TranslatedPageLayoutPage | null> {
    const dir = this.entryDir(key);
    try {
      const [raw, pdfStat] = await Promise.all([
        readFile(join(dir, `page-${pageNum}.json`), "utf8"),
        stat(join(dir, `page-${pageNum}.pdf`)),
      ]);
      if (!pdfStat.isFile() || pdfStat.size <= 0) return null;
      const parsed = parseTranslatedPageLayoutPage(JSON.parse(raw));
      if (parsed.page !== pageNum) return null;
      await this.touch(key);
      return parsed;
    } catch {
      return null;
    }
  }

  async readCleanPdfPage(
    key: string,
    pageNum: number,
  ): Promise<Uint8Array | null> {
    const dir = this.entryDir(key);
    try {
      const bytes = await readFile(join(dir, `page-${pageNum}.pdf`));
      if (bytes.length === 0) return null;
      await this.touch(key);
      return bytes;
    } catch {
      return null;
    }
  }

  async writePages(
    key: string,
    ruleVersion: string,
    pageCount: number,
    pages: readonly TranslatedPageLayoutPage[],
    pdfPathsByPage: ReadonlyMap<number, string>,
  ): Promise<void> {
    const dir = this.entryDir(key);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await Promise.all(
      pages.map(async (page) => {
        const pdfPath = pdfPathsByPage.get(page.page);
        if (!pdfPath) return;
        const pdfBytes = await readFile(pdfPath);
        await atomicWriteFile(join(dir, `page-${page.page}.pdf`), pdfBytes);
        await atomicWriteFile(
          join(dir, `page-${page.page}.json`),
          JSON.stringify(page),
        );
      }),
    );
    await atomicWriteFile(
      join(dir, "meta.json"),
      JSON.stringify({
        key,
        rule_version: ruleVersion,
        page_count: pageCount,
      }),
    );
    await this.touch(key);
    await this.evict(key);
  }

  async readLayout(key: string): Promise<TranslatedPageLayout | null> {
    const dir = this.entryDir(key);
    try {
      const [raw, pdfStat] = await Promise.all([
        readFile(join(dir, "layout.json"), "utf8"),
        stat(join(dir, "clean.pdf")),
      ]);
      if (!pdfStat.isFile() || pdfStat.size <= 0) return null;
      const parsed = parseTranslatedPageLayout(JSON.parse(raw));
      if (parsed.key !== key) return null;
      await this.touch(key);
      return parsed;
    } catch {
      return null;
    }
  }

  async readCleanPdf(key: string): Promise<Uint8Array | null> {
    const dir = this.entryDir(key);
    try {
      const bytes = await readFile(join(dir, "clean.pdf"));
      if (bytes.length === 0) return null;
      await this.touch(key);
      return bytes;
    } catch {
      return null;
    }
  }

  async write(
    key: string,
    layout: TranslatedPageLayout,
    cleanPdfPath: string,
  ): Promise<void> {
    const targetDir = this.entryDir(key);
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const pdfBytes = await readFile(cleanPdfPath);
    await Promise.all([
      atomicWriteFile(join(targetDir, "clean.pdf"), pdfBytes),
      atomicWriteFile(join(targetDir, "layout.json"), JSON.stringify(layout)),
      atomicWriteFile(
        join(targetDir, "meta.json"),
        JSON.stringify({
          key,
          rule_version: layout.rule_version,
          page_count: layout.pages.length,
        }),
      ),
    ]);
    await this.touch(key);
    await this.evict(key);
  }

  private async evict(keepKey: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.rootDir);
    } catch {
      return;
    }
    const keys = names.filter((n) => isTranslatedPageKey(n));
    if (keys.length <= this.limit) return;

    const entries = await Promise.all(
      keys.map(async (k) => {
        try {
          const s = await stat(this.entryDir(k));
          return { key: k, mtimeMs: s.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const valid = entries
      .filter((e): e is { key: string; mtimeMs: number } => e !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.key.localeCompare(b.key));

    let excess = valid.length - this.limit;
    for (const entry of valid) {
      if (excess <= 0) break;
      if (entry.key === keepKey) continue;
      await rm(this.entryDir(entry.key), { recursive: true, force: true });
      excess--;
    }
  }
}

export interface TranslatedPageMaterialResolution {
  readonly primary_pdf_sha256: string;
  readonly translation_sha256: string;
  /** Lazily invoked only on cache miss to read primary PDF bytes and per-page blocks. */
  readonly loadInputs: (signal?: AbortSignal) => Promise<{
    readonly pdfBytes: Uint8Array;
    readonly blocksByPage: ReadonlyMap<
      number,
      readonly TranslatedPageSourceBlock[]
    >;
  }>;
}

export type TranslatedPageMaterialResolver = (
  documentVersionId: string,
  targetLanguage: TranslationLanguage,
  signal?: AbortSignal,
) => Promise<TranslatedPageMaterialResolution>;

/** Optional paragraph-continuation metadata from proofread arrangement (`paragraph-break-v3`). */
export type ArrangementContinuationInput = Partial<
  Pick<
    ArrangementSnapshot,
    "break_candidates" | "break_decisions" | "operations"
  >
>;

/** Build per-page blocks from an arranged or legacy proofread version and its stored translation. */
export function mapBlocksByPage(
  blocks: readonly {
    readonly leaf_id: string;
    readonly type: string;
    readonly role: string;
    readonly region: readonly [number, number, number, number] | null;
    readonly page_index: number;
    readonly source: string;
  }[],
  translationFile: DocumentTranslationFile,
  arrangement?: ArrangementContinuationInput | null,
): Map<number, TranslatedPageSourceBlock[]> {
  const pageByLeaf = new Map<string, number>();
  const sourceByLeaf = new Map<string, string>();
  for (const b of blocks) {
    pageByLeaf.set(b.leaf_id, b.page_index);
    sourceByLeaf.set(b.leaf_id, b.source);
  }

  // Per-leaf translation pieces (spec 9.6) and Source 1 continuations (same unit_id).
  const translationByLeaf = new Map<string, string>();
  const continuesByLeaf = new Map<string, string>();
  for (const unit of translationFile.units) {
    for (let i = 1; i < unit.segment_ids.length; i++) {
      const prevId = unit.segment_ids[i - 1]!;
      const currId = unit.segment_ids[i]!;
      const prevPage = pageByLeaf.get(prevId);
      const currPage = pageByLeaf.get(currId);
      if (
        prevPage !== undefined &&
        prevPage === currPage &&
        prevId !== currId &&
        !continuesByLeaf.has(currId)
      ) {
        continuesByLeaf.set(currId, prevId);
      }
    }
    if (unit.translation === null) continue;
    if (unit.segment_ids.length === 1) {
      translationByLeaf.set(unit.segment_ids[0]!, unit.translation);
    } else if (unit.segment_ids.length > 1) {
      const pieces = splitTranslation(
        unit.translation,
        unit.segment_ids.map((id) => [...(sourceByLeaf.get(id) ?? "")].length),
      );
      unit.segment_ids.forEach((segId, idx) => {
        translationByLeaf.set(segId, pieces[idx] ?? "");
      });
    }
  }

  // Source 2 continuations: proofread `paragraph-break-v3` decisions & merge operations.
  if (arrangement) {
    const decisionByCandidate = new Map<string, "merge" | "keep">();
    for (const d of arrangement.break_decisions ?? []) {
      decisionByCandidate.set(d.candidate_id, d.decision);
    }
    for (const c of arrangement.break_candidates ?? []) {
      const dec = decisionByCandidate.get(c.candidate_id);
      const isMerged =
        dec === "merge" || (dec === undefined && c.automatic === true);
      if (!isMerged) continue;
      const leftPage = pageByLeaf.get(c.left_leaf_id);
      const rightPage = pageByLeaf.get(c.right_leaf_id);
      if (
        leftPage !== undefined &&
        leftPage === rightPage &&
        c.left_leaf_id !== c.right_leaf_id &&
        !continuesByLeaf.has(c.right_leaf_id)
      ) {
        continuesByLeaf.set(c.right_leaf_id, c.left_leaf_id);
      }
    }
    for (const op of arrangement.operations ?? []) {
      if (op.kind !== "merge") continue;
      for (let i = 1; i < op.leaf_ids.length; i++) {
        const prevId = op.leaf_ids[i - 1]!;
        const currId = op.leaf_ids[i]!;
        const prevPage = pageByLeaf.get(prevId);
        const currPage = pageByLeaf.get(currId);
        if (
          prevPage !== undefined &&
          prevPage === currPage &&
          prevId !== currId &&
          !continuesByLeaf.has(currId)
        ) {
          continuesByLeaf.set(currId, prevId);
        }
      }
    }
  }

  const byPage = new Map<number, TranslatedPageSourceBlock[]>();
  for (const b of blocks) {
    const leafTranslation = translationByLeaf.get(b.leaf_id);
    const isTranslated =
      leafTranslation !== undefined &&
      TRANSLATED_UNIT_TYPES.has(b.type) &&
      !KEPT_ROLES.has(b.role) &&
      b.source.trim().length > 0;
    const entry: TranslatedPageSourceBlock = {
      leaf_id: b.leaf_id,
      type: b.type,
      role: b.role,
      region: b.region,
      source: b.source,
      translated: isTranslated,
      ...(isTranslated ? { translation: leafTranslation } : {}),
      ...(continuesByLeaf.has(b.leaf_id)
        ? { continues: continuesByLeaf.get(b.leaf_id)! }
        : {}),
    };
    const list = byPage.get(b.page_index);
    if (list) list.push(entry);
    else byPage.set(b.page_index, [entry]);
  }
  return byPage;
}

/**
 * Default resolver wired in production bootstrap: resolves a fixed document
 * version, its stored translation, its primary PDF bytes and its proofread leaves.
 */
export function createTranslatedPageResolver(options: {
  readonly documents: Pick<
    DocumentReadService,
    "withVerifiedTextVersion" | "withMaterialFile"
  >;
  readonly corrected: Pick<SqliteArchiveTextStorage, "load">;
  readonly legacy: Pick<SqliteProofreadStorage, "documentSource">;
  readonly annotations: Pick<SqliteAnnotationStorage, "current">;
  readonly translations: Pick<DocumentTranslationStore, "lookup" | "load">;
}): TranslatedPageMaterialResolver {
  return async (documentVersionId, targetLanguage, signal) => {
    let version: DocumentRef;
    try {
      version = await options.documents.withVerifiedTextVersion(
        documentVersionId,
        async (v) => v,
        signal,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new TranslatedPageUnavailableError("document-not-found", {
        cause: error,
      });
    }

    if (version.schema_version !== 2) {
      throw new TranslatedPageUnavailableError("document-not-proofread");
    }

    const annotation = await options.annotations.current(
      version.document_version_id,
      signal,
    );
    const found = await options.translations.lookup(
      version,
      annotation?.annotation_id ?? null,
      signal,
      targetLanguage,
    );
    if (!found.row) {
      throw new TranslatedPageUnavailableError(
        found.state === "stale" ? "translation-stale" : "translation-missing",
      );
    }

    const row = found.row;
    return {
      primary_pdf_sha256: version.source_material_ref.asset_sha256,
      translation_sha256: row.sha256,
      loadInputs: async (loadSignal) => {
        const translationFile = parseDocumentTranslationFile(
          await options.translations.load(row, loadSignal),
        );

        const pdfBytes = await options.documents.withMaterialFile(
          {
            literature_id: version.source_material_ref.literature_id,
            asset_id: version.source_material_ref.asset_id,
            asset_sha256: version.source_material_ref.asset_sha256,
          },
          async (material, rangeChunks) => {
            if (material.byte_size > MAX_PDF_BYTES) {
              throw new TranslatedPageUnavailableError("pdf-too-large");
            }
            const chunks: Uint8Array[] = [];
            for await (const chunk of rangeChunks(0, material.byte_size)) {
              loadSignal?.throwIfAborted();
              chunks.push(chunk);
            }
            return Buffer.concat(chunks);
          },
          loadSignal,
        );

        const { blocks, arrangement } =
          await options.documents.withVerifiedTextVersion(
            version.document_version_id,
            async (v, _bytes, structure) => {
              if (v.schema_version !== 2) {
                throw new TranslatedPageUnavailableError(
                  "document-not-proofread",
                );
              }
              if (isArrangedBuilder(v.builder_version)) {
                const output = await options.corrected.load(
                  v.proofread_id,
                  loadSignal,
                );
                if (!output) {
                  throw new TranslatedPageUnavailableError(
                    "proofread-source-missing",
                  );
                }
                return {
                  blocks: output.bundle.leaves.flatMap((leaf) =>
                    leaf.destination.kind === "assigned"
                      ? [
                          {
                            leaf_id: leaf.leaf.leaf_id,
                            type: leaf.leaf.type,
                            role: leaf.destination.target.role,
                            region: leaf.leaf.region,
                            page_index: leaf.leaf.page_index,
                            source:
                              leaf.corrected_text ?? leaf.leaf.original_text,
                          },
                        ]
                      : [],
                  ),
                  arrangement: output.bundle.arrangement,
                };
              }
              const legacySource = await options.legacy.documentSource(
                v.proofread_id,
                loadSignal,
              );
              const parsedBlocks = parseProofreadBlocksV1(
                JSON.parse(
                  new TextDecoder("utf-8", { fatal: true }).decode(
                    legacySource.blocks,
                  ),
                ),
                v.resources.map((r) => r.reference),
              );
              const roles = new Map(
                annotation?.segment_roles.map((s) => [s.segment_id, s.role]),
              );
              const segments = new Map(
                structure.segments.flatMap((s) =>
                  "block_id" in s ? [[s.block_id, s] as const] : [],
                ),
              );
              return {
                blocks: parsedBlocks.blocks.flatMap((block) => {
                  const seg = segments.get(block.block_id);
                  return seg
                    ? [
                        {
                          leaf_id: block.block_id,
                          type: block.type,
                          role: roles.get(seg.segment_id) ?? "",
                          region: block.region,
                          page_index: block.page,
                          source: block.text,
                        },
                      ]
                    : [];
                }),
                arrangement: null,
              };
            },
            loadSignal,
          );

        return {
          pdfBytes,
          blocksByPage: mapBlocksByPage(blocks, translationFile, arrangement),
        };
      },
    };
  };
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Translated-page service with per-library disk LRU cache, per-page window
 * generation, and per-page single-flight deduplication (ADR 0083, spec 9.10).
 */
export class TranslatedPageService {
  readonly cache: TranslatedPageCache;
  private readonly inFlight = new Map<string, Promise<TranslatedPageLayout>>();
  private readonly inFlightPages = new Map<
    string,
    Promise<TranslatedPageLayoutPage | null>
  >();
  private readonly resolveRuntime: () => Promise<MupdfRuntime | undefined>;
  private readonly generate: (
    key: string,
    resolution: TranslatedPageMaterialResolution,
  ) => Promise<TranslatedPageLayout>;
  private readonly generateWindow: (
    key: string,
    resolution: TranslatedPageMaterialResolution,
    pageNums: readonly number[],
  ) => Promise<ReadonlyMap<number, TranslatedPageLayoutPage>>;

  constructor(
    private readonly options: {
      readonly cacheDir: string;
      readonly resolveMaterial: TranslatedPageMaterialResolver;
      readonly language?: TranslationLanguage;
      readonly cacheLimit?: number;
      readonly resolveRuntime?: () => Promise<MupdfRuntime | undefined>;
      /** Optional test seam overriding whole-document artifact generation. */
      readonly generate?: (options: {
        readonly key: string;
        readonly resolution: TranslatedPageMaterialResolution;
        readonly cache: TranslatedPageCache;
        readonly runtime: MupdfRuntime;
      }) => Promise<TranslatedPageLayout>;
      /** Optional test seam overriding per-page window generation. */
      readonly generateWindow?: (options: {
        readonly key: string;
        readonly pageNums: readonly number[];
        readonly resolution: TranslatedPageMaterialResolution;
        readonly cache: TranslatedPageCache;
        readonly runtime: MupdfRuntime;
      }) => Promise<ReadonlyMap<number, TranslatedPageLayoutPage>>;
    },
  ) {
    this.cache = new TranslatedPageCache(
      options.cacheDir,
      options.cacheLimit ?? TRANSLATED_PAGE_CACHE_LIMIT,
    );
    this.resolveRuntime = options.resolveRuntime ?? resolveMupdfRuntime;
    this.generate = async (key, resolution) => {
      const runtime = await this.resolveRuntime();
      if (!runtime) {
        throw new TranslatedPageUnavailableError("mupdf-unavailable");
      }
      if (options.generate) {
        return options.generate({
          key,
          resolution,
          cache: this.cache,
          runtime,
        });
      }
      const { pdfBytes, blocksByPage } = await resolution.loadInputs();
      const workDir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-gen-"));
      try {
        const pdfPath = join(workDir, "source.pdf");
        const outPdfPath = join(workDir, "clean.pdf");
        await writeFile(pdfPath, pdfBytes);
        const { layout } = await buildTranslatedPageArtifacts({
          key,
          pdfPath,
          outPdfPath,
          blocksByPage,
          runtime,
        });
        await this.cache.write(key, layout, outPdfPath);
        return layout;
      } catch (error) {
        if (error instanceof TranslatedPageUnavailableError) throw error;
        throw new TranslatedPageUnavailableError("generation-failed", {
          cause: error,
        });
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    };
    this.generateWindow = async (key, resolution, pageNums) => {
      const runtime = await this.resolveRuntime();
      if (!runtime) {
        throw new TranslatedPageUnavailableError("mupdf-unavailable");
      }
      if (options.generateWindow) {
        return options.generateWindow({
          key,
          pageNums,
          resolution,
          cache: this.cache,
          runtime,
        });
      }
      const { pdfBytes, blocksByPage } = await resolution.loadInputs();
      const workDir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-win-"));
      try {
        const pdfPath = join(workDir, "source.pdf");
        await writeFile(pdfPath, pdfBytes);
        const built = await buildTranslatedPageWindow({
          pdfPath,
          outDir: workDir,
          pageIndices: pageNums.map((n) => n - 1),
          blocksByPage,
          runtime,
        });
        await this.cache.writePages(
          key,
          TRANSLATED_PAGE_RULE_VERSION,
          built.page_count,
          built.pages,
          built.pdfPathsByPage,
        );
        const byPage = new Map<number, TranslatedPageLayoutPage>();
        for (const p of built.pages) byPage.set(p.page, p);
        return byPage;
      } catch (error) {
        if (error instanceof TranslatedPageUnavailableError) throw error;
        throw new TranslatedPageUnavailableError("generation-failed", {
          cause: error,
        });
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    };
  }

  private resolveLanguage(value: unknown): TranslationLanguage {
    if (value === null || value === undefined || value === "") {
      if (!this.options.language) throw new TranslationInputError();
      return this.options.language;
    }
    if (!isTranslationLanguage(value)) throw new TranslationInputError();
    return value;
  }

  private async layoutPages(
    key: string,
    resolution: TranslatedPageMaterialResolution,
    range: { readonly start: number; readonly end: number },
    signal?: AbortSignal,
  ): Promise<TranslatedPageLayout> {
    const meta = await this.cache.readMeta(key);
    const effectiveEnd = meta
      ? Math.min(range.end, meta.page_count)
      : range.end;
    if (effectiveEnd < range.start) {
      return {
        key,
        rule_version: TRANSLATED_PAGE_RULE_VERSION,
        pages: [],
      };
    }

    const requestedNums: number[] = [];
    for (let n = range.start; n <= effectiveEnd; n++) requestedNums.push(n);

    const results = new Map<number, TranslatedPageLayoutPage>();
    const waitList: Promise<void>[] = [];
    const missing: number[] = [];

    const cachedList = await Promise.all(
      requestedNums.map((n) => this.cache.readPage(key, n)),
    );
    for (let i = 0; i < requestedNums.length; i++) {
      const n = requestedNums[i]!;
      const hit = cachedList[i];
      if (hit) {
        results.set(n, hit);
        continue;
      }
      const existing = this.inFlightPages.get(`${key}:${n}`);
      if (existing) {
        waitList.push(
          existing.then((page) => {
            if (page) results.set(n, page);
          }),
        );
      } else {
        missing.push(n);
      }
    }

    // Group missing pages into windows of [p .. p + 3] (spec 9.10), skipping
    // pages already cached or already being generated by another request.
    const scheduled = new Set<number>();
    for (const startPage of missing) {
      if (scheduled.has(startPage)) continue;
      const rawEnd = meta
        ? Math.min(meta.page_count, startPage + TRANSLATED_PAGE_WINDOW_SIZE - 1)
        : startPage + TRANSLATED_PAGE_WINDOW_SIZE - 1;
      const candNums: number[] = [];
      for (let wp = startPage; wp <= rawEnd; wp++) {
        if (scheduled.has(wp) || this.inFlightPages.has(`${key}:${wp}`))
          continue;
        candNums.push(wp);
      }
      const candCached = await Promise.all(
        candNums.map((wp) => this.cache.readPage(key, wp)),
      );
      const windowNums: number[] = [];
      for (let i = 0; i < candNums.length; i++) {
        const wp = candNums[i]!;
        if (candCached[i]) {
          if (wp >= range.start && wp <= effectiveEnd) {
            results.set(wp, candCached[i]!);
          }
          continue;
        }
        // Re-check inFlightPages after async readPage to avoid duplicate starts.
        const raceExisting = this.inFlightPages.get(`${key}:${wp}`);
        if (raceExisting) {
          if (wp >= range.start && wp <= effectiveEnd) {
            waitList.push(
              raceExisting.then((page) => {
                if (page) results.set(wp, page);
              }),
            );
          }
          continue;
        }
        windowNums.push(wp);
        scheduled.add(wp);
      }
      // Only spawn a window if at least one requested page in [start..effectiveEnd]
      // actually still needs generation (never spawn a prefetch-only tail window
      // when another concurrent caller already started generating the requested page).
      const hasRequestedInWindow = windowNums.some(
        (wp) => wp >= range.start && wp <= effectiveEnd,
      );
      if (!windowNums.length || !hasRequestedInWindow) continue;

      const windowPromise = this.generateWindow(key, resolution, windowNums);
      for (const wp of windowNums) {
        const pKey = `${key}:${wp}`;
        const perPagePromise = windowPromise
          .then((byPage) => byPage.get(wp) ?? null)
          .finally(() => {
            if (this.inFlightPages.get(pKey) === perPagePromise) {
              this.inFlightPages.delete(pKey);
            }
          });
        this.inFlightPages.set(pKey, perPagePromise);
        if (wp >= range.start && wp <= effectiveEnd) {
          waitList.push(
            perPagePromise.then((page) => {
              if (page) results.set(wp, page);
            }),
          );
        } else {
          // Suppress unhandled rejection for prefetch pages outside caller's range;
          // caller's own requested pages in waitList surface any error.
          perPagePromise.catch(() => {});
        }
      }
    }

    if (waitList.length) {
      await awaitWithSignal(Promise.all(waitList), signal);
    }

    const pages = requestedNums
      .map((n) => results.get(n))
      .filter((p): p is TranslatedPageLayoutPage => p !== undefined);

    return {
      key,
      rule_version: TRANSLATED_PAGE_RULE_VERSION,
      pages,
    };
  }

  async layout(
    documentVersionId: unknown,
    targetLanguage: unknown,
    signal?: AbortSignal,
    pagesParam?: unknown,
  ): Promise<TranslatedPageLayout> {
    if (
      typeof documentVersionId !== "string" ||
      !DOC_VERSION_ID.test(documentVersionId)
    )
      throw new TranslationInputError();
    const language = this.resolveLanguage(targetLanguage);
    const hasPages =
      pagesParam !== undefined && pagesParam !== null && pagesParam !== "";
    if (hasPages && typeof pagesParam !== "string") {
      throw new TranslationInputError();
    }
    const range = hasPages
      ? parseTranslatedPagesParam(pagesParam as string)
      : null;

    const resolution = await this.options.resolveMaterial(
      documentVersionId,
      language,
      signal,
    );
    const key = computeTranslatedPageKey(
      resolution.primary_pdf_sha256,
      resolution.translation_sha256,
      TRANSLATED_PAGE_RULE_VERSION,
    );

    if (range) {
      return this.layoutPages(key, resolution, range, signal);
    }

    const cached = await this.cache.readLayout(key);
    if (cached) return cached;

    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          // Double-check cache inside single-flight entry in case another caller just finished.
          const recheck = await this.cache.readLayout(key);
          if (recheck) return recheck;
          return await this.generate(key, resolution);
        } finally {
          this.inFlight.delete(key);
        }
      })();
      this.inFlight.set(key, pending);
    }

    return awaitWithSignal(pending, signal);
  }

  async cleanPdf(
    key: unknown,
    pageParam?: unknown,
  ): Promise<{ readonly bytes: Uint8Array; readonly etag: string }> {
    if (!isTranslatedPageKey(key)) throw new TranslationInputError();
    const hasPage =
      pageParam !== undefined && pageParam !== null && pageParam !== "";
    if (hasPage) {
      if (typeof pageParam !== "string") throw new TranslationInputError();
      const pageNum = parseTranslatedSinglePageParam(pageParam);
      const bytes = await this.cache.readCleanPdfPage(key, pageNum);
      if (!bytes) {
        throw new TranslatedPageUnavailableError("clean-pdf-not-found");
      }
      return { bytes, etag: `"${key}-p${pageNum}"` };
    }
    const bytes = await this.cache.readCleanPdf(key);
    if (!bytes) {
      throw new TranslatedPageUnavailableError("clean-pdf-not-found");
    }
    return { bytes, etag: `"${key}"` };
  }
}
