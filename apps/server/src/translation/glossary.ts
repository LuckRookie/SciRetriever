import type {
  DocumentTranslationGlossaryEntry,
  TranslationLanguage,
} from "@sciretriever/contracts";
import { DocumentLayersStore } from "../layers/document.js";
import type { FileStore } from "../storage/files/store.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import {
  TranslationError,
  emptyTranslationUsage,
  type DocumentGlossaryInput,
  type TranslationService,
  type UnitTranslationUsage,
} from "./service.js";
import type { TranslationText } from "./unit-source.js";
import { lane2CacheKey } from "./usage.js";

/** Key terms and quantities of the current reading layers, when there are any. */
async function layerTerms(
  database: SqliteWorker,
  files: FileStore,
  { document, basis, content_version }: TranslationText,
  signal?: AbortSignal,
): Promise<Pick<DocumentGlossaryInput, "key_terms" | "quantities"> | null> {
  if (document.schema_version !== 2 || !basis) return null;
  try {
    const store = new DocumentLayersStore(database, files),
      row = await store.row(
        {
          literature_id: document.source_material_ref.literature_id,
          asset_id: document.source_material_ref.asset_id,
          document_version_id: document.document_version_id,
          content_version,
        },
        signal,
      );
    if (row?.status !== "complete" || !(await store.current(row, signal)))
      return null;
    const { digest, points, data } = await store.load(row, signal),
      unique = (texts: readonly string[], most: number) =>
        [...new Set(texts.map((t) => t.trim()).filter(Boolean))].slice(0, most),
      key_terms = unique(
        [...digest.summary.key_terms, ...points.flatMap((p) => p.key_terms)],
        120,
      ),
      quantities = unique(
        data.map((d) => d.quantity),
        40,
      );
    return {
      ...(key_terms.length ? { key_terms } : {}),
      ...(quantities.length ? { quantities } : {}),
    };
  } catch {
    // Missing or unreadable reading layers: the text alone gives the terms.
    signal?.throwIfAborted();
    return null;
  }
}

interface PaperGlossary {
  readonly glossary: readonly DocumentTranslationGlossaryEntry[] | undefined;
  readonly used_layers: boolean;
  readonly failed: boolean;
  readonly usage: UnitTranslationUsage;
  /** No model could be used at all. */
  readonly unavailable: unknown;
}
/** One glossary for a paper, before its first batch (spec 9.3); without one the translation goes on. */
export async function paperGlossary(
  options: {
    readonly database: SqliteWorker;
    readonly files: FileStore;
    readonly translation: Partial<Pick<TranslationService, "extractGlossary">>;
  },
  text: TranslationText,
  metadata: {
    readonly title: string | null;
    readonly abstract?: string | null;
  },
  language: TranslationLanguage,
  force: boolean,
  signal?: AbortSignal,
): Promise<PaperGlossary> {
  const { translation } = options,
    none = {
      ...{ glossary: undefined, used_layers: false, failed: false },
      ...{ usage: emptyTranslationUsage(), unavailable: null },
    };
  if (!translation.extractGlossary) return none;
  const { terms, document, units } = text,
    title = metadata.title ?? terms.title,
    layers = await layerTerms(options.database, options.files, text, signal),
    used_layers = layers !== null;
  try {
    const extracted = await translation.extractGlossary(
      {
        title,
        abstract: terms.abstract ?? metadata.abstract ?? null,
        headings: terms.headings
          .filter((heading) => heading !== title?.trim())
          .slice(0, 80),
        keywords: terms.keywords.slice(0, 40),
        ...layers,
      },
      language,
      [metadata.title ?? "", ...units.map((u) => u.source)].join("\n"),
      {
        force,
        cache_key: lane2CacheKey(
          document.source_material_ref.literature_id,
          "glossary",
        ),
        ...(signal ? { signal } : {}),
      },
    );
    return {
      ...none,
      used_layers,
      glossary: extracted.failed ? undefined : extracted.glossary,
      failed: extracted.failed,
      usage: extracted.usage,
    };
  } catch (error) {
    const code = error instanceof TranslationError && error.code;
    if (code === "translation-model-unavailable")
      return { ...none, used_layers, unavailable: error };
    if (code === "translation-cancelled" || signal?.aborted) throw error;
    return { ...none, used_layers, failed: true };
  }
}
