import { createHash } from "node:crypto";
import {
  parseProofreadBlocksV1,
  type DocumentRef,
} from "@sciretriever/contracts";
import { isArrangedBuilder } from "../archive/render.js";
import type { DocumentReadService } from "../document/read.js";
import type { SqliteDocumentStorage } from "../document/storage.js";
import type { SqliteArchiveTextStorage } from "../storage/archive-text.js";
import type { SqliteProofreadStorage } from "../storage/proofread.js";
import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import type { DocumentTranslationStore } from "./document.js";
import { leavesOf, type FullTextSource } from "./fulltext.js";
import {
  TranslatedPageUnavailableError,
  mapBlocksByPage,
  type ArrangementContinuationInput,
  type TranslatedPageMaterialResolver,
} from "./translated-page.js";
import { draftLeaves, draftSegmentLeaves } from "./unit-source.js";

const MAX_PDF_BYTES = 256 * 1024 * 1024;

interface PageSourceOptions {
  readonly documents: Pick<
    DocumentReadService,
    "withVerifiedTextVersion" | "withMaterialFile"
  >;
  readonly drafts: Pick<SqliteDocumentStorage, "draftContent">;
  readonly corrected: Pick<SqliteArchiveTextStorage, "load">;
  readonly legacy: Pick<SqliteProofreadStorage, "documentSource">;
  readonly annotations: Pick<SqliteAnnotationStorage, "current">;
  readonly translations: Pick<DocumentTranslationStore, "lookup" | "read">;
}
interface PageBlocks {
  readonly blocks: Parameters<typeof mapBlocksByPage>[0];
  readonly arrangement?: ArrangementContinuationInput | null;
  readonly segments?: FullTextSource["segments"];
}
/** The blocks of a fixed version, of either text level, with their places on the page. */
async function pageBlocks(
  options: PageSourceOptions,
  document: DocumentRef,
  roles: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<PageBlocks> {
  if (document.schema_version === 3) {
    const content = await options.drafts.draftContent(document, signal);
    return {
      blocks: draftLeaves(content),
      segments: draftSegmentLeaves(content),
    };
  }
  if (isArrangedBuilder(document.builder_version)) {
    const output = await options.corrected.load(document.proofread_id, signal);
    if (!output)
      throw new TranslatedPageUnavailableError("proofread-source-missing");
    return {
      blocks: output.bundle.leaves.flatMap(
        ({ leaf, destination, corrected_text }) =>
          destination.kind === "assigned"
            ? [
                {
                  leaf_id: leaf.leaf_id,
                  type: leaf.type,
                  role: destination.target.role,
                  region: leaf.region,
                  page_index: leaf.page_index,
                  source: corrected_text ?? leaf.original_text,
                },
              ]
            : [],
      ),
      arrangement: output.bundle.arrangement ?? null,
    };
  }
  const source = await options.legacy.documentSource(
      document.proofread_id,
      signal,
    ),
    { blocks } = parseProofreadBlocksV1(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(source.blocks),
      ),
      document.resources.map((r) => r.reference),
    );
  return options.documents.withVerifiedTextVersion(
    document.document_version_id,
    async (_version, _bytes, structure) => {
      const segments = new Map(
        structure.segments.flatMap((s) =>
          "block_id" in s ? [[s.block_id, s] as const] : [],
        ),
      );
      return {
        blocks: blocks.flatMap((block) => {
          const segment = segments.get(block.block_id);
          return segment
            ? [
                {
                  leaf_id: block.block_id,
                  type: block.type,
                  role: roles.get(segment.segment_id) ?? "",
                  region: block.region,
                  page_index: block.page,
                  source: block.text,
                },
              ]
            : [];
        }),
      };
    },
    signal,
  );
}

/**
 * Default resolver wired in production bootstrap: resolves a fixed document
 * version of either text level, its translation as far as it is made, its
 * primary PDF bytes and its blocks.
 */
export function createTranslatedPageResolver(
  options: PageSourceOptions,
): TranslatedPageMaterialResolver {
  return async (documentVersionId, targetLanguage, signal) => {
    let document: DocumentRef;
    try {
      document = await options.documents.withVerifiedTextVersion(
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
    const annotation =
        document.schema_version === 2
          ? await options.annotations.current(
              document.document_version_id,
              signal,
            )
          : null,
      found = await options.translations.lookup(
        document,
        annotation?.annotation_id ?? null,
        signal,
        targetLanguage,
      );
    if (!found.row && !found.live)
      throw new TranslatedPageUnavailableError(
        found.state === "stale" ? "translation-stale" : "translation-missing",
      );
    // What is done now, fixed for this answer; the next one takes more.
    const made = found.live?.file() ?? null,
      material = document.source_material_ref;
    return {
      primary_pdf_sha256: material.asset_sha256,
      ...(made
        ? {
            transient: true,
            translation_sha256: createHash("sha256")
              .update(JSON.stringify(made))
              .digest("hex"),
          }
        : { translation_sha256: found.row!.sha256 }),
      loadInputs: async (loadSignal) => {
        const file =
            made ?? (await options.translations.read(found, loadSignal))!,
          pdfBytes = await options.documents.withMaterialFile(
            {
              literature_id: material.literature_id,
              asset_id: material.asset_id,
              asset_sha256: material.asset_sha256,
            },
            async ({ byte_size }, rangeChunks) => {
              if (byte_size > MAX_PDF_BYTES)
                throw new TranslatedPageUnavailableError("pdf-too-large");
              const chunks: Uint8Array[] = [];
              for await (const chunk of rangeChunks(0, byte_size)) {
                loadSignal?.throwIfAborted();
                chunks.push(chunk);
              }
              return Buffer.concat(chunks);
            },
            loadSignal,
          ),
          { blocks, arrangement, segments } = await pageBlocks(
            options,
            document,
            new Map(
              annotation?.segment_roles.map((s) => [
                s.segment_id,
                String(s.role),
              ]),
            ),
            loadSignal,
          );
        return {
          pdfBytes,
          blocksByPage: mapBlocksByPage(
            blocks,
            {
              ...file,
              units: file.units.map((unit) => ({
                ...unit,
                segment_ids: leavesOf(unit.segment_ids, segments),
              })),
            },
            arrangement,
          ),
        };
      },
    };
  };
}
