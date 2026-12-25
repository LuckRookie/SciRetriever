import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import { type DocumentTranslationStore } from "../translation/document.js";
import { translationOrigin } from "../translation/progress.js";
import { translationBasis, unitSpan } from "../translation/unit-source.js";
import { segmentLocation, segmentPageRegion, readSegment } from "./location.js";
import { locateDocumentQuote } from "./quote-locate.js";
import { buildLayersOverview } from "./layers-overview.js";
import type { DocumentLayersStore } from "../layers/document.js";
import {
  LayersReader,
  layersMarkdownHeader,
  layersMarkdownPoint,
  layersMarkdownSection,
} from "../layers/read.js";
import { LiteratureMetadataService } from "../literature/metadata-service.js";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  ContractValidationError,
  parseDocumentReadRequest,
  parseDocumentDraftDifferencesRequest,
  parseDocumentTranslationRequest,
  parseDocumentLayersRequest,
  parseDocumentLocateRequest,
  LAYERS_OUTLINE_MAX_LIMIT,
  type DocumentLayersResult,
  type DocumentLocateResult,
  type DocumentLayersSummary,
  parseDocumentMaterialBytesRequest,
  parseDocumentResourceBytesRequest,
  documentReadTitle,
  DOCUMENT_READ_MAX_BYTES,
  DOCUMENT_READ_MAX_EVIDENCE,
  DOCUMENT_READ_MAX_RESOURCE_BYTES,
  parseDocumentMaterialRef,
  parseEvidenceRef,
  sha256,
  canonicalJsonBytes,
  DRAFT_ROLE_COVERAGE_NOTE,
  type DocumentReadOperation,
  type DocumentReadRequestMap,
  type DocumentReadResultMap,
  type DocumentMaterialRef,
  type DocumentRef,
  type DocumentResource,
  type DocumentStructure,
  type EvidenceRef,
  type DocumentAlignmentFile,
  type DocumentAlignmentPair,
  type DocumentTranslationFile,
  type DocumentTranslationSummary,
  type DocumentTranslationResult,
  type TranslationLanguage,
  type TranslationOrigin,
  archiveContentVersion,
} from "@sciretriever/contracts";
import {
  SqliteWorkerError,
  type SqliteWorker,
} from "../storage/sqlite/worker.js";
import { schemaCacheGeneration } from "../storage/sqlite/schema-path.js";
import type { FileRangeChunks } from "../storage/files/reader.js";
import { SqliteDocumentStorage } from "./storage.js";
import {
  isProofreadDocumentStructure,
  type VerifiedDocumentStructure,
} from "./verification-cache.js";

const MAX_MATERIAL_BYTES = 256 * 1024 * 1024;
const MAX_MATERIAL_LOCATION_CACHE_ENTRIES = 256;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type { DocumentSelector } from "@sciretriever/contracts";
export type { VerifiedDocumentStructure } from "./verification-cache.js";

export class DocumentReadError extends Error {
  constructor(
    readonly code:
      | "document-v3-required"
      | "document-missing"
      | "material-missing"
      | "material-stale"
      | "document-invalid"
      | "document-unsupported"
      | "document-integrity"
      | "document-budget"
      | "document-cancelled"
      | "document-closed"
      | "translation-unavailable"
      | "layers-unavailable",
    options?: ErrorOptions & {
      /** Non-secret facts a reader can act on, such as `state` and `reason`. */
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(code, options);
    this.details = options?.details;
  }
  readonly details: Readonly<Record<string, unknown>> | undefined;
}
function invalid(): never {
  throw new DocumentReadError("document-invalid");
}
function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DocumentReadError("document-cancelled");
}
function request<K extends DocumentReadOperation>(
  kind: K,
  value: unknown,
): DocumentReadRequestMap[K] {
  return parseDocumentReadRequest(kind, value);
}
function checksum(core: object): string {
  return createHash("sha256").update(JSON.stringify(core)).digest("hex");
}
/** Cursor is an integrity marker, not an authorization token. Every range is revalidated. */
function cursor(
  kind: string,
  version: DocumentRef,
  selector: unknown,
  next: number,
): string {
  const core = {
    kind,
    version: version.document_version_id,
    representation: version.representation_sha256,
    selector,
    next,
  };
  return Buffer.from(
    JSON.stringify({ ...core, checksum: checksum(core) }),
  ).toString("base64url");
}
function cursorPosition(
  value: unknown,
  kind: string,
  version: DocumentRef,
  selector: unknown,
  start: number,
  end: number,
): number {
  if (value === null) return start;
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  )
    invalid();
  let item: Record<string, unknown>;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) invalid();
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      invalid();
    item = parsed as Record<string, unknown>;
  } catch {
    return invalid();
  }
  const core = {
    kind: item.kind,
    version: item.version,
    representation: item.representation,
    selector: item.selector,
    next: item.next,
  };
  if (
    Object.keys(item).sort().join() !==
      [...Object.keys(core), "checksum"].sort().join() ||
    item.checksum !== checksum(core) ||
    item.kind !== kind ||
    item.version !== version.document_version_id ||
    item.representation !== version.representation_sha256 ||
    // The expected selector already passed its operation's request parser.
    // Match its exact shape and values without treating every object as a slice.
    !isDeepStrictEqual(item.selector, selector) ||
    !Number.isSafeInteger(item.next) ||
    (item.next as number) < start ||
    (item.next as number) >= end
  )
    invalid();
  return item.next as number;
}
function safeEnd(bytes: Uint8Array, start: number, end: number): number {
  for (let at = end; at > start && at >= end - 3; at--) {
    try {
      decoder.decode(bytes.subarray(start, at));
      return at;
    } catch {
      /* try prior UTF-8 boundary */
    }
  }
  return start;
}
function capabilities(
  document?: DocumentRef,
  structure?: VerifiedDocumentStructure,
) {
  return {
    text: true,
    outline: true,
    resources: true,
    table_context: document?.schema_version === 2,
    figure_caption: document?.schema_version === 2,
    page:
      document?.schema_version === 2 ||
      !!structure?.segments.some((s) => "page" in s),
    bbox:
      document?.schema_version === 2 ||
      !!structure?.segments.some((s) => "region" in s && s.region !== null),
  } as const;
}
function gaps(document?: DocumentRef, structure?: VerifiedDocumentStructure) {
  const caps = capabilities(document, structure);
  return [
    ...(!caps.table_context ? ["table-structure-unavailable" as const] : []),
    ...(!caps.figure_caption ? ["figure-caption-unavailable" as const] : []),
    ...(!caps.page ? ["page-location-unavailable" as const] : []),
    ...(!caps.bbox ? ["bbox-unavailable" as const] : []),
  ];
}
function textLevel(document: DocumentRef) {
  return document.schema_version === 3
    ? ("draft" as const)
    : ("proofread" as const);
}

function readingRef(document: DocumentRef) {
  return {
    document_id: document.document_id,
    document_version_id: document.document_version_id,
    representation_sha256: document.representation_sha256,
    source_material_ref: document.source_material_ref,
    locator_scheme: document.locator_scheme,
  };
}
function resourceContext(
  structure: VerifiedDocumentStructure,
  bytes: Uint8Array,
  reference: string,
) {
  let fence: { marker: string; width: number } | null = null;
  let comment = false;
  let rawHtml = false;
  for (const item of structure.segments) {
    // Corrected segments are blocks, and can contain several Markdown lines.
    const lines = decoder
      .decode(bytes.subarray(item.start_utf8, item.end_utf8))
      .split(/\r?\n/u);
    for (const line of lines) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (fence) {
        if (
          match &&
          match[1]![0] === fence.marker &&
          match[1]!.length >= fence.width &&
          !match[2]!.trim()
        )
          fence = null;
        continue;
      }
      if (match) {
        fence = { marker: match[1]![0]!, width: match[1]!.length };
        continue;
      }
      if (comment) {
        if (line.includes("-->")) comment = false;
        continue;
      }
      if (line.includes("<!--")) {
        comment = !line.includes("-->");
        continue;
      }
      if (rawHtml) {
        if (line.trim() === "") rawHtml = false;
        continue;
      }
      if (/^ {0,3}</u.test(line)) {
        rawHtml = true;
        continue;
      }
      if (/^ {4}|^\t/u.test(line) || /[`~]/u.test(line)) continue;
      const image = /^ {0,3}!\[[^\]\r\n]{0,256}\]\(([^()\s]+)\)[ \t]*$/u.exec(
        line,
      );
      if (image?.[1] === reference) return item;
    }
  }
  return undefined;
}

export class DocumentReadService {
  private readonly verificationScope = new AsyncLocalStorage<{
    bytes: number;
    reserve: ((bytes: number) => void) | undefined;
    versions: Map<
      string,
      {
        version: DocumentRef;
        markdown: Uint8Array;
        structure: VerifiedDocumentStructure;
      }
    >;
  }>();
  private readonly active = new Set<Promise<unknown>>();
  private stopped = false;
  private closing: Promise<void> | undefined;
  private cachedSchema:
    | {
        readonly database: SqliteWorker;
        readonly generation: number;
        readonly version: number;
      }
    | undefined;
  private readonly materialLocationCache = new Map<
    string,
    {
      readonly database: SqliteWorker;
      readonly assetVersion: number;
      readonly located: {
        readonly material: DocumentMaterialRef;
        readonly path: string;
      };
    }
  >();
  constructor(
    private readonly database: SqliteWorker,
    private readonly storage: SqliteDocumentStorage,
    private readonly annotations: SqliteAnnotationStorage | null = null,
    /** Stored full-text translation (ADR 0068); null reads original text only. */
    private readonly translations: DocumentTranslationStore | null = null,
    /** Stored reading layers (ADR 0069); null reads none. */
    private readonly layerStore: DocumentLayersStore | null = null,
  ) {}
  private currentSchemaGeneration(): number {
    const path =
      typeof this.database.catalogPath === "string"
        ? this.database.catalogPath
        : undefined;
    return schemaCacheGeneration(
      path && path !== ":memory:" ? path : undefined,
    );
  }
  private currentAssetVersion(): number {
    return typeof this.database.assetMutationVersion === "number"
      ? this.database.assetMutationVersion
      : -1;
  }
  private async requireDocumentV3(): Promise<void> {
    const generation = this.currentSchemaGeneration();
    let version: number;
    if (
      this.cachedSchema &&
      this.cachedSchema.database === this.database &&
      this.cachedSchema.generation === generation
    ) {
      version = this.cachedSchema.version;
    } else {
      version = Number((await this.database.schema()).schema_version);
      this.cachedSchema = {
        database: this.database,
        generation: this.currentSchemaGeneration(),
        version,
      };
    }
    if (![19].includes(version)) {
      throw new DocumentReadError("document-v3-required");
    }
  }
  /** `describe.layers` (spec 10.7). */
  private async layersSummary(
    document: DocumentRef,
    signal?: AbortSignal,
  ): Promise<DocumentLayersSummary> {
    const annotation =
      document.schema_version === 2 && this.annotations
        ? await this.annotations.current(document.document_version_id, signal)
        : null;
    return this.layerStore!.summary(
      document,
      annotation?.annotation_id ?? null,
      signal,
    );
  }
  /**
   * The translation of a fixed version in a language (spec 9.6, 9.6.1): the
   * requested one, else the library default.
   */
  private async translationOf(
    document: DocumentRef,
    signal?: AbortSignal,
    withFile = true,
    requested?: TranslationLanguage,
  ) {
    if (!this.translations) return null;
    const language = requested ?? this.translations.language;
    const annotation =
      document.schema_version === 2 && this.annotations
        ? await this.annotations.current(document.document_version_id, signal)
        : null;
    const found = await this.translations.lookup(
      document,
      annotation?.annotation_id ?? null,
      signal,
      language,
    );
    let file: DocumentTranslationFile | null = null;
    if (withFile) {
      try {
        file = await this.translations.read(found, signal);
      } catch (error) {
        throw new DocumentReadError("document-integrity", { cause: error });
      }
    }
    let alignment: DocumentAlignmentFile | null = null;
    if (found.row?.alignment_sha256 && !found.live) {
      try {
        alignment = await this.translations.loadAlignment(found.row, signal);
      } catch (error) {
        throw new DocumentReadError("document-integrity", { cause: error });
      }
    }
    const aligned = alignment
      ? alignment.units.filter((u) => u.pairs !== null).length
      : 0;
    const summary: DocumentTranslationSummary = {
      target_language: language,
      state: found.state,
      units: found.row?.unit_count ?? 0,
      translated: found.row?.translated_count ?? 0,
      ...found.live?.counts,
      aligned,
      ...translationOrigin(document, found),
    };
    // Languages of this content version that have a translation (spec 9.6.1);
    // only describe lists them.
    const basis = translationBasis(document, annotation?.annotation_id ?? null),
      languages =
        !withFile && basis
          ? await this.translations.languages(
              document.document_version_id,
              await archiveContentVersion(document.document_version_id, basis),
              signal,
            )
          : [];
    return {
      summary,
      file,
      alignment,
      alignmentState: (!found.live && found.row?.alignment_state) || null,
      languages,
      origin: { state: found.state, ...translationOrigin(document, found) },
      language: {
        target_language: summary.target_language,
        ...translationOrigin(document, found),
      },
    };
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.stopped = true;
      this.cachedSchema = undefined;
      this.materialLocationCache.clear();
      this.closing = Promise.allSettled([...this.active]).then(() => undefined);
    }
    return this.closing;
  }
  private async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new DocumentReadError("document-closed");
    const operation = work();
    this.active.add(operation);
    try {
      return await operation;
    } finally {
      this.active.delete(operation);
    }
  }
  /** One logical result read may cite a fixed document many times. Keep only
   * its verified immutable bytes for this operation, never across requests. */
  withReadScope<T>(
    work: () => Promise<T>,
    reserve?: (bytes: number) => void,
  ): Promise<T> {
    if (this.verificationScope.getStore()) return work();
    const scope = {
      bytes: 0,
      reserve,
      versions: new Map<
        string,
        {
          version: DocumentRef;
          markdown: Uint8Array;
          structure: VerifiedDocumentStructure;
        }
      >(),
    };
    return this.run(() =>
      this.verificationScope.run(scope, async () => {
        try {
          return await work();
        } finally {
          scope.versions.clear();
          scope.bytes = 0;
        }
      }),
    );
  }
  private async version<T>(
    id: string,
    signal: AbortSignal | undefined,
    consume: (
      version: DocumentRef,
      markdown: Uint8Array,
      structure: VerifiedDocumentStructure,
    ) => Promise<T>,
    reserveVerifiedBytes?: (bytes: number) => void,
  ): Promise<T> {
    check(signal);
    // Budgeted retrieval keeps its own accounting and bypasses this reuse.
    const scope = reserveVerifiedBytes
      ? undefined
      : this.verificationScope.getStore();
    const verified = scope?.versions.get(id);
    if (verified) {
      try {
        const result = await consume(
          verified.version,
          verified.markdown,
          verified.structure,
        );
        check(signal);
        return result;
      } catch (error) {
        if (error instanceof DocumentReadError) throw error;
        throw new DocumentReadError(
          signal?.aborted ? "document-cancelled" : "document-integrity",
          { cause: error },
        );
      }
    }
    await this.requireDocumentV3();
    let snapshot;
    try {
      snapshot = await this.database.documentVersion(id);
    } catch (error) {
      if (error instanceof SqliteWorkerError) {
        this.cachedSchema = undefined;
        throw error;
      }
      throw new DocumentReadError("document-integrity", { cause: error });
    }
    if (!snapshot) throw new DocumentReadError("document-missing");
    try {
      const result = await this.storage.withVerifiedDocument(
        id,
        async (version, bytes, structure) => {
          if (
            version.document_version_id !==
              snapshot.version.document_version_id ||
            version.representation_sha256 !==
              snapshot.version.representation_sha256
          )
            throw new Error("document snapshot changed");
          check(signal);
          const weight = bytes.byteLength + version.structure.byte_size;
          if (
            scope &&
            !scope.versions.has(id) &&
            scope.versions.size < 16 &&
            scope.bytes + weight <= 32 * 1024 * 1024
          ) {
            scope.bytes += weight;
            scope.versions.set(id, { version, markdown: bytes, structure });
          }
          return consume(version, bytes, structure);
        },
        signal,
        (bytes) => {
          this.verificationScope.getStore()?.reserve?.(bytes);
          reserveVerifiedBytes?.(bytes);
        },
      );
      check(signal);
      return result;
    } catch (error) {
      if (error instanceof DocumentReadError) throw error;
      if (signal?.aborted)
        throw new DocumentReadError("document-cancelled", { cause: error });
      throw new DocumentReadError("document-integrity", { cause: error });
    }
  }

  /** Explicit two-level port for readers whose contract accepts drafts. */
  withVerifiedTextVersion<T>(
    documentVersionId: string,
    consume: (
      version: DocumentRef,
      markdown: Uint8Array,
      structure: VerifiedDocumentStructure,
    ) => Promise<T>,
    signal?: AbortSignal,
    reserveVerifiedBytes?: (bytes: number) => void,
  ): Promise<T> {
    return this.run(() =>
      this.version(documentVersionId, signal, consume, reserveVerifiedBytes),
    );
  }

  /** Corrected-only port: consumers do not acquire draft admission implicitly. */
  withVerifiedVersion<T>(
    documentVersionId: string,
    consume: (
      version: DocumentRef,
      markdown: Uint8Array,
      structure: DocumentStructure,
    ) => Promise<T>,
    signal?: AbortSignal,
    reserveVerifiedBytes?: (bytes: number) => void,
  ): Promise<T> {
    return this.run(() =>
      this.version(
        documentVersionId,
        signal,
        async (version, bytes, structure) => {
          if (
            version.schema_version === 3 ||
            !isProofreadDocumentStructure(structure)
          )
            throw new DocumentReadError("document-unsupported");
          return consume(version, bytes, structure);
        },
        reserveVerifiedBytes,
      ),
    );
  }

  parts(
    literatureId: string,
    offset: number,
    limit: number,
    signal?: AbortSignal,
  ) {
    return this.run(async () => {
      check(signal);
      const value = await this.database.documentParts(
        literatureId,
        offset,
        limit,
      );
      check(signal);
      return value;
    });
  }
  /** Human audit surface; intentionally absent from processor document tools. */
  corrections(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new ContractValidationError(
          ["$"],
          [{ path: "$", reason: "expected object" }],
        );
      const requiredKeys = [
        "document_version_id",
        "segment_id",
        "max_bytes",
        "continuation",
      ];
      const actualKeys = Object.keys(value);
      const missing = requiredKeys.filter((k) => !Object.hasOwn(value, k));
      const extra = actualKeys.filter((k) => !requiredKeys.includes(k));
      if (missing.length > 0 || extra.length > 0) {
        const fields = [
          ...missing.map((path) => ({ path, reason: "required" })),
          ...extra.map((path) => ({ path, reason: "unknown field" })),
        ];
        throw new ContractValidationError(
          fields.map((f) => f.path),
          fields,
        );
      }
      const r = value as Record<string, unknown>;
      const selected = request("slice", {
        document_version_id: r.document_version_id,
        selector: { kind: "segment", segment_id: r.segment_id },
        max_bytes: r.max_bytes,
        continuation: r.continuation,
      });
      return this.version(
        selected.document_version_id,
        signal,
        async (document, _bytes, structure) => {
          if (document.schema_version !== 2)
            throw new DocumentReadError("document-unsupported");
          const segment = structure.segments.find(
            (s) => s.segment_id === r.segment_id,
          );
          if (!segment) invalid();
          const corrections = await this.storage.corrections(
            document,
            String(r.segment_id),
            signal,
          );
          // Correction records can exceed a response budget. A fixed-version JSON stream is lossless and resumable.
          const bytes = Buffer.from(JSON.stringify(corrections));
          const start = cursorPosition(
            selected.continuation,
            "corrections",
            document,
            selected.selector,
            0,
            bytes.length,
          );
          const end = safeEnd(
            bytes,
            start,
            Math.min(bytes.length, start + selected.max_bytes),
          );
          if (end <= start) invalid();
          return {
            document: readingRef(document),
            segment_id: r.segment_id,
            location: segmentLocation(segment),
            encoding: "json-utf8",
            text: decoder.decode(bytes.subarray(start, end)),
            actual_range: { start_utf8: start, end_utf8: end },
            total_bytes: bytes.length,
            continuation:
              end < bytes.length
                ? cursor("corrections", document, selected.selector, end)
                : null,
          };
        },
      );
    });
  }
  draftDifferences(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = parseDocumentDraftDifferencesRequest(value);
      return this.version(
        r.document_version_id,
        signal,
        async (document, _bytes, structure) => {
          if (document.schema_version !== 3)
            throw new DocumentReadError("document-unsupported");
          const segment = structure.segments.find(
            (s) => s.segment_id === r.segment_id,
          );
          const location = segment && segmentLocation(segment);
          if (!segment || !location) invalid();
          const differences = await this.storage.draftDifferences(
            document,
            r.segment_id,
            signal,
          );
          const bytes = canonicalJsonBytes(differences);
          const selector = { kind: "segment", segment_id: r.segment_id };
          const start = cursorPosition(
            r.continuation,
            "draft-differences",
            document,
            selector,
            0,
            bytes.length,
          );
          const end = safeEnd(
            bytes,
            start,
            Math.min(bytes.length, start + r.max_bytes),
          );
          if (end <= start) invalid();
          return {
            document: readingRef(document),
            segment_id: r.segment_id,
            location,
            text_level: "draft" as const,
            basis: location.basis,
            encoding: "json-utf8" as const,
            text: decoder.decode(bytes.subarray(start, end)),
            actual_range: { start_utf8: start, end_utf8: end },
            total_bytes: bytes.length,
            continuation:
              end < bytes.length
                ? cursor("draft-differences", document, selector, end)
                : null,
          };
        },
      );
    });
  }
  describe(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("describe", value);
      const id = r.document_version_id;
      return this.version(id, signal, async (document, _bytes, structure) => ({
        text_level: textLevel(document),
        ...(document.schema_version === 3
          ? { draft_summary: (await this.database.draftVersionFacts(id))! }
          : {}),
        document: readingRef(document),
        capabilities: capabilities(document, structure),
        gaps: gaps(document, structure),
        section_count: structure.sections.length,
        segment_count: structure.segments.length,
        resource_count: document.resources.length,
        long_document:
          "long_document" in structure ? structure.long_document : null,
        ...("layout" in structure && structure.layout
          ? { layout: structure.layout }
          : {}),
        ...(this.translations
          ? await this.translationOf(
              document,
              signal,
              false,
              r.target_language,
            ).then((found) => ({
              translation: found!.summary,
              translation_languages: found!.languages,
            }))
          : {}),
        ...(this.layerStore
          ? { layers: await this.layersSummary(document, signal) }
          : {}),
      }));
    });
  }
  /**
   * Stored translation by unit (spec 9.6), in a section or the whole
   * document. Pages stop at 200 units or 64 KiB of translated text.
   */
  translation(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DocumentTranslationResult> {
    return this.run(async () => {
      const r = parseDocumentTranslationRequest(value);
      if (!this.translations)
        throw new DocumentReadError("translation-unavailable");
      return this.version(
        r.document_version_id,
        signal,
        async (document, _bytes, structure) => {
          if (
            r.section_id !== null &&
            !structure.sections.some((s) => s.section_id === r.section_id)
          )
            invalid();
          const found = (await this.translationOf(
            document,
            signal,
            true,
            r.target_language,
          ))!;
          const sections = new Map(
            structure.segments.map((s) => [s.segment_id, s.section_id]),
          );
          const units =
            found.file?.units.filter(
              (u) =>
                r.section_id === null ||
                sections.get(u.unit_id) === r.section_id,
            ) ?? [];
          const selector = {
            section_id: r.section_id,
            target_language: found.summary.target_language,
          };
          const start = cursorPosition(
            r.cursor,
            "translation",
            document,
            selector,
            0,
            units.length + 1,
          );
          const alignedByUnit = new Map<
            string,
            readonly DocumentAlignmentPair[] | null
          >(found.alignment?.units.map((u) => [u.unit_id, u.pairs]) ?? []);
          const page: DocumentTranslationResult["units"][number][] = [];
          let size = 0;
          for (const u of units.slice(start, start + r.limit)) {
            const n = Buffer.byteLength(u.translation ?? "");
            if (page.length && size + n > DOCUMENT_READ_MAX_BYTES) break;
            size += n;
            const pairs = alignedByUnit.get(u.unit_id) ?? null;
            page.push({
              unit_id: u.unit_id,
              segment_ids: u.segment_ids,
              translation: u.translation,
              alignment: pairs !== null ? { pairs } : null,
            });
          }
          const next = start + page.length;
          return {
            document: readingRef(document),
            text_level: textLevel(document),
            machine_translation: true as const,
            target_language: found.summary.target_language,
            ...found.origin,
            alignment_state: found.alignmentState,
            units: page,
            total: units.length,
            next_cursor:
              next < units.length
                ? cursor("translation", document, selector, next)
                : null,
          };
        },
      );
    });
  }
  /**
   * Stored reading layers (spec 10.7): the overview in one page, the outline
   * by points with their evidence, or either as Markdown. Reads only stored
   * content; never builds layers or calls a model.
   */
  layers(value: unknown, signal?: AbortSignal): Promise<DocumentLayersResult> {
    return this.run(async () => {
      const r = parseDocumentLayersRequest(value);
      const result: unknown = await this.version(
        r.document_version_id,
        signal,
        async (document, bytes, structure) => {
          const unavailable = (state: string, reason: string | null) =>
            new DocumentReadError("layers-unavailable", {
              details: { state, reason },
            });
          if (!this.layerStore) throw unavailable("none", null);
          const annotation =
            document.schema_version === 2 && this.annotations
              ? await this.annotations.current(
                  document.document_version_id,
                  signal,
                )
              : null;
          const found = await this.layerStore.lookup(
            document,
            annotation?.annotation_id ?? null,
            signal,
          );
          if (found.state !== "complete" || !found.row)
            throw unavailable(found.state, found.row?.reason ?? null);
          let file;
          try {
            file = await this.layerStore.load(found.row, signal);
          } catch (error) {
            throw new DocumentReadError("document-integrity", { cause: error });
          }
          const part = file.translation;
          // The translation part has one language (spec 10.5, 9.6.1); asked
          // for another, the translated readings are unavailable.
          const requested =
            r.target_language ??
            this.translations?.language ??
            part?.target_language;
          if (
            r.text !== "original" &&
            (!part || part.target_language !== requested)
          )
            throw new DocumentReadError("translation-unavailable");
          // Evidence translations come from the stored translation in the
          // part's language; its positions count only on the same file.
          let translated = null;
          if (part && r.text !== "original" && this.translations) {
            const row = await this.translations.row(
              document.document_version_id,
              file.content_version,
              part.target_language,
              signal,
            );
            if (row && row.status !== "same-language")
              try {
                translated = {
                  file: await this.translations.load(row, signal),
                  aligned: row.sha256 === part.translation_sha256,
                };
              } catch (error) {
                throw new DocumentReadError("document-integrity", {
                  cause: error,
                });
              }
          }
          const reader = new LayersReader({
            mode: r.text,
            markdown: bytes,
            structure: structure as never,
            file,
            roles: new Map(
              (annotation?.segment_roles ?? []).map((s) => [
                s.segment_id,
                String(s.role),
              ]),
            ),
            translation: translated?.file ?? null,
            aligned: translated?.aligned ?? false,
          });
          const common = {
            document: readingRef(document),
            text_level: textLevel(document),
            part: r.part,
            text: r.text,
            state: "complete" as const,
            machine_written: true as const,
            model: file.model,
            prompt_version: file.prompt_version,
          };
          const marks = () =>
            r.text === "original"
              ? {}
              : {
                  machine_translation: true as const,
                  target_language: part!.target_language,
                  untranslated: reader.untranslated,
                };
          const title = await new LiteratureMetadataService(this.database)
            .read(document.source_material_ref.literature_id, signal)
            .then((m) => m.literature.metadata.title ?? null)
            .catch(() => null);
          check(signal);
          if (r.part === "overview")
            return buildLayersOverview(
              common,
              marks(),
              reader,
              title,
              r,
              file.points.length,
            );
          const selector = {
            part: r.part,
            text: r.text,
            format: r.format,
            ...(r.text === "original" ? {} : { target_language: requested }),
          };
          const start = cursorPosition(
            r.cursor,
            "layers",
            document,
            selector,
            0,
            file.points.length + 1,
          );
          const limit = Math.min(r.limit, LAYERS_OUTLINE_MAX_LIMIT);
          const points = [];
          let size = 0,
            markdown =
              r.format === "markdown" && start === 0
                ? layersMarkdownHeader(title, reader, r.text)
                : "";
          // The digest (and its untranslated texts) is on the first Markdown page only.
          let section: string | null | undefined =
            start > 0 ? file.points[start - 1]!.section_id : undefined;
          for (
            let i = start;
            i < file.points.length && points.length < limit;
            i++
          ) {
            const counted = reader.untranslated;
            const point = reader.point(i),
              evidence = reader.evidence(i);
            const piece =
              r.format === "markdown"
                ? (section !== point.section_id
                    ? layersMarkdownSection(
                        reader.sectionLine(point.section_id),
                      )
                    : "") +
                  layersMarkdownPoint(point, evidence) +
                  "\n"
                : JSON.stringify({ ...point, evidence });
            const n = Buffer.byteLength(piece);
            if (points.length && size + n > DOCUMENT_READ_MAX_BYTES) {
              // A point left for the next page is not counted on this one.
              reader.untranslated = counted;
              break;
            }
            size += n;
            section = point.section_id;
            if (r.format === "markdown") markdown += piece;
            points.push({ ...point, evidence });
          }
          const next = start + points.length;
          const next_cursor =
            next < file.points.length
              ? cursor("layers", document, selector, next)
              : null;
          if (r.format === "markdown")
            return {
              ...common,
              format: "markdown" as const,
              markdown: markdown.trimEnd() + "\n",
              total: file.points.length,
              next_cursor,
              ...marks(),
            };
          // Evidence references of the page, as slice gives them.
          const evidence: EvidenceRef[] = [];
          const seen = new Set<string>();
          const segments = new Map(
            structure.segments.map((s) => [s.segment_id, s]),
          );
          for (const p of points)
            for (const e of p.evidence)
              for (const id of e.kind === "block"
                ? [e.segment_id]
                : e.segment_ids) {
                const item = segments.get(id);
                if (
                  !item ||
                  seen.has(id) ||
                  evidence.length >= DOCUMENT_READ_MAX_EVIDENCE
                )
                  continue;
                seen.add(id);
                evidence.push(
                  parseEvidenceRef({
                    schema_version: 1,
                    target_kind: "document",
                    locator_scheme: "utf8-segment-v1",
                    document_version_id: document.document_version_id,
                    representation_sha256: document.representation_sha256,
                    locator: { kind: "segment", segment_id: item.segment_id },
                    ...(segmentPageRegion(item)
                      ? { page_region: segmentPageRegion(item) }
                      : {}),
                    content_sha256: await sha256(
                      bytes.subarray(item.start_utf8, item.end_utf8),
                    ),
                  }),
                );
              }
          return {
            ...common,
            format: "json" as const,
            points,
            // The lines of the sections this page's notes belong to.
            sections: reader.sectionLines(
              new Set(points.map((p) => p.section_id)),
            ),
            evidence,
            total: file.points.length,
            next_cursor,
            ...marks(),
          };
        },
      );
      return result as DocumentLayersResult;
    });
  }
  default(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("default", value);
      const literature = r.literature_id;
      const asset = r.asset_id;
      check(signal);
      await this.requireDocumentV3();
      const material = await this.database.documentMaterial(literature, asset);
      if (!material || material.material.asset_sha256 !== r.asset_sha256)
        throw new DocumentReadError("material-missing");
      const current = await this.database.documentDefault(
        literature,
        asset,
        r.asset_sha256,
      );
      check(signal);
      return {
        material: material.material,
        default: current,
        gap: current ? null : "document-missing",
      };
    });
  }
  private async annotation(
    id: string,
    selected: string | null | undefined,
    signal?: AbortSignal,
  ) {
    if (!this.annotations) {
      if (selected) invalid();
      return null;
    }
    const a = selected
      ? await this.annotations.byId(selected, signal)
      : await this.annotations.current(id, signal);
    if (selected && !a) invalid();
    if (a && a.document_version_id !== id) invalid();
    return a;
  }
  outline(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DocumentReadResultMap["outline"]> {
    return this.run(async () => {
      const r = request("outline", value);
      const id = r.document_version_id;
      const limit = r.limit;
      return this.version(id, signal, async (document, _bytes, structure) => {
        if (document.schema_version === 3 && r.annotation_id) invalid();
        const annotation =
          document.schema_version === 3
            ? null
            : await this.annotation(id, r.annotation_id, signal);
        const roles = new Map(
          annotation?.sections.map((s) => [s.section_id, s]),
        );
        const selected = annotation?.annotation_id ?? null;
        const start = cursorPosition(
          r.cursor,
          "outline",
          document,
          selected,
          0,
          structure.sections.length + 1,
        );
        const items: DocumentReadResultMap["outline"]["sections"] =
          structure.sections.slice(start, start + limit).map((item) => ({
            ...item,
            ...(document.schema_version === 3
              ? { role: null, role_source: null }
              : roles.has(item.section_id)
                ? {
                    role: roles.get(item.section_id)!.role,
                    role_source: roles.get(item.section_id)!.role_source,
                  }
                : {}),
            ...documentReadTitle(item.title),
          }));
        const next = start + items.length;
        return {
          ...(annotation ? { annotation_id: annotation.annotation_id } : {}),
          document: readingRef(document),
          text_level: textLevel(document),
          sections: items,
          total: structure.sections.length,
          next_cursor:
            next < structure.sections.length
              ? cursor("outline", document, selected, next)
              : null,
          capabilities: capabilities(document, structure),
          gaps: items.some((item) => item.title_truncated)
            ? [...gaps(document, structure), "outline-title-truncated"]
            : gaps(document, structure),
        };
      });
    });
  }
  segments(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("segments", value);
      const id = r.document_version_id;
      const limit = r.limit;
      const sectionId = r.section_id;
      return this.version(id, signal, async (document, _bytes, structure) => {
        if (
          sectionId !== null &&
          !structure.sections.some((s) => s.section_id === sectionId)
        )
          invalid();
        if (document.schema_version === 3 && r.annotation_id) invalid();
        const annotation =
          document.schema_version === 3
            ? null
            : await this.annotation(id, r.annotation_id, signal);
        if (r.roles?.length && !annotation && document.schema_version !== 3)
          invalid();
        const wholeDraft = document.schema_version === 3 && !!r.roles?.length;
        const roles = new Map(
          annotation?.segment_roles.map((s) => [s.segment_id, s.role]),
        );
        const selector =
          annotation || r.roles?.length
            ? {
                section_id: sectionId,
                annotation_id: annotation?.annotation_id ?? null,
                roles: r.roles ?? [],
              }
            : sectionId;
        const candidates =
          wholeDraft || sectionId === null
            ? structure.segments
            : structure.segments.filter((s) => s.section_id === sectionId);
        const items =
          r.roles?.length && !wholeDraft
            ? candidates.filter((s) =>
                r.roles!.some((role) => role === roles.get(s.segment_id)),
              )
            : candidates;
        const start = cursorPosition(
          r.cursor,
          "segments",
          document,
          selector,
          0,
          items.length + 1,
        );
        const page = items.slice(start, start + limit);
        const next = start + page.length;
        return {
          ...(annotation ? { annotation_id: annotation.annotation_id } : {}),
          document: readingRef(document),
          text_level: textLevel(document),
          segments: page.map(readSegment),
          ...(wholeDraft ? { coverage_note: DRAFT_ROLE_COVERAGE_NOTE } : {}),
          total: items.length,
          next_cursor:
            next < items.length
              ? cursor("segments", document, selector, next)
              : null,
          capabilities: capabilities(document, structure),
          gaps: gaps(document, structure),
        };
      });
    });
  }
  resources(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("resources", value);
      const id = r.document_version_id;
      const limit = r.limit;
      return this.version(id, signal, async (document, _bytes, structure) => {
        const start = cursorPosition(
          r.cursor,
          "resources",
          document,
          null,
          0,
          document.resources.length + 1,
        );
        const page = document.resources.slice(start, start + limit);
        const next = start + page.length;
        return {
          document: readingRef(document),
          text_level: textLevel(document),
          resources: page,
          total: document.resources.length,
          next_cursor:
            next < document.resources.length
              ? cursor("resources", document, null, next)
              : null,
          capabilities: capabilities(document, structure),
          gaps: gaps(document, structure),
        };
      });
    });
  }
  slice(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("slice", value);
      const id = r.document_version_id;
      const max = r.max_bytes;
      const selector = r.selector;
      const s = selector;
      const selectedId =
        s.kind === "section"
          ? s.section_id
          : s.kind === "segment"
            ? s.segment_id
            : s.kind === "resource-context"
              ? s.resource_id
              : null;
      const mode = r.text ?? "original";
      return this.version(id, signal, async (document, bytes, structure) => {
        const translated =
          mode === "original"
            ? null
            : this.translations
              ? (await this.translationOf(
                  document,
                  signal,
                  true,
                  r.target_language,
                ))!
              : null;
        if (
          mode !== "original" &&
          (!translated || ["none", "stale"].includes(translated.summary.state))
        )
          // Never the original text passed off as a translation (spec 9.6).
          throw new DocumentReadError("translation-unavailable");
        const marks = translated
          ? {
              machine_translation: translated.summary.state !== "same-language",
              ...translated.language,
            }
          : null;
        const resource =
          s.kind === "resource-context"
            ? document.resources.find((item) => item.resource_id === selectedId)
            : undefined;
        const context = resource
          ? resourceContext(structure, bytes, resource.reference)
          : undefined;
        const selected =
          s.kind === "section"
            ? structure.sections.find((item) => item.section_id === selectedId)
            : s.kind === "segment"
              ? structure.segments.find(
                  (item) => item.segment_id === selectedId,
                )
              : s.kind === "resource-context"
                ? context
                : s.end_utf8 <= bytes.length
                  ? { start_utf8: s.start_utf8, end_utf8: s.end_utf8 }
                  : undefined;
        if (resource && !context)
          return {
            document: readingRef(document),
            text_level: textLevel(document),
            selector,
            actual_range: null,
            text: "",
            evidence: [],
            related_resources: [resource],
            truncated: false,
            continuation: null,
            capabilities: capabilities(document, structure),
            gaps: [
              ...gaps(document, structure),
              "resource-context-unavailable",
            ],
            ...(marks ? { ...marks, untranslated_units: 0 } : {}),
          };
        if (!selected) invalid();
        if (translated && marks)
          return this.translatedSlice(
            document,
            bytes,
            structure,
            selector,
            selected,
            r,
            mode as "translation" | "bilingual",
            translated.file!,
            marks,
            resource,
            signal,
          );
        const start = cursorPosition(
          r.continuation,
          "slice",
          document,
          selector,
          selected.start_utf8,
          selected.end_utf8,
        );
        let end = safeEnd(
          bytes,
          start,
          Math.min(selected.end_utf8, start + max),
        );
        if (end <= start) invalid();
        let evidencePageLimit = false;
        let complete = 0;
        let lastCompleteEnd = start;
        for (let index = 0; index < structure.segments.length; index++) {
          if (index % 256 === 0) {
            check(signal);
            await yieldToEventLoop();
          }
          const item = structure.segments[index]!;
          if (item.end_utf8 <= start) continue;
          if (item.start_utf8 >= end) break;
          if (item.start_utf8 >= start && item.end_utf8 <= end) {
            if (complete === DOCUMENT_READ_MAX_EVIDENCE) {
              end = lastCompleteEnd;
              evidencePageLimit = true;
              break;
            }
            complete++;
            lastCompleteEnd = item.end_utf8;
          }
        }
        if (end <= start) invalid();
        const text = decoder.decode(bytes.subarray(start, end));
        const covered = structure.segments.filter(
          (item) => item.start_utf8 >= start && item.end_utf8 <= end,
        );
        const partialSegment = structure.segments.some(
          (item) =>
            item.start_utf8 < end &&
            item.end_utf8 > start &&
            (item.start_utf8 < start || item.end_utf8 > end),
        );
        const evidence: EvidenceRef[] = [];
        for (const [index, item] of covered.entries()) {
          if (index % 8 === 0) {
            check(signal);
            await yieldToEventLoop();
          }
          evidence.push(
            parseEvidenceRef({
              schema_version: 1,
              target_kind: "document",
              locator_scheme: "utf8-segment-v1",
              document_version_id: document.document_version_id,
              representation_sha256: document.representation_sha256,
              locator: { kind: "segment", segment_id: item.segment_id },
              ...(segmentPageRegion(item)
                ? { page_region: segmentPageRegion(item) }
                : {}),
              content_sha256: await sha256(
                bytes.subarray(item.start_utf8, item.end_utf8),
              ),
            }),
          );
        }
        const truncated = end < selected.end_utf8;
        check(signal);
        return {
          document: readingRef(document),
          text_level: textLevel(document),
          selector,
          actual_range: { start_utf8: start, end_utf8: end },
          text,
          evidence,
          ...(document.schema_version === 2 || document.schema_version === 3
            ? {
                locations: covered.flatMap((s) => {
                  const location = segmentLocation(s);
                  return location ? [location] : [];
                }),
              }
            : {}),
          related_resources: resource ? [resource] : [],
          truncated,
          continuation: truncated
            ? cursor("slice", document, selector, end)
            : null,
          capabilities: capabilities(document, structure),
          gaps: [
            ...gaps(document, structure),
            ...(partialSegment ? ["partial-segment"] : []),
            ...(evidencePageLimit ? ["evidence-page-limit"] : []),
          ],
        };
      });
    });
  }
  /**
   * A slice whose translatable units are the stored translation (spec 9.6).
   * The range and continuation stay original UTF-8 positions; structure bytes
   * and untranslated content are copied as they are, a unit's text is
   * replaced whole. No evidence: only original text locates evidence.
   */
  private async translatedSlice(
    document: DocumentRef,
    bytes: Uint8Array,
    structure: VerifiedDocumentStructure,
    selector: DocumentReadRequestMap["slice"]["selector"],
    selected: { start_utf8: number; end_utf8: number },
    r: DocumentReadRequestMap["slice"],
    mode: "translation" | "bilingual",
    file: DocumentTranslationFile,
    marks: TranslationOrigin & {
      machine_translation: boolean;
      target_language: string;
    },
    resource: DocumentResource | undefined,
    signal?: AbortSignal,
  ) {
    const state = {
      selector,
      text: mode,
      target_language: marks.target_language,
    };
    const start = cursorPosition(
      r.continuation,
      "slice-translation",
      document,
      state,
      selected.start_utf8,
      selected.end_utf8,
    );
    const segments = new Map(structure.segments.map((s) => [s.segment_id, s]));
    const spans: {
      start: number;
      payload: number;
      end: number;
      translation: string | null;
      heading: boolean;
    }[] = [];
    for (const [index, unit] of file.units.entries()) {
      if (index % 256 === 0) {
        check(signal);
        await yieldToEventLoop();
      }
      const found = unit.segment_ids.map((id) => segments.get(id));
      if (found.some((x) => !x)) continue;
      const first = found[0]!,
        last = found.at(-1)!;
      if (last.end_utf8 <= start || first.start_utf8 >= selected.end_utf8)
        continue;
      const span = unitSpan(
        bytes,
        found as (typeof first)[],
        unit.source_sha256,
      );
      if (span)
        spans.push({
          ...span,
          translation: unit.translation,
          heading: first.kind === "heading",
        });
    }
    spans.sort((a, b) => a.start - b.start);
    const max = r.max_bytes;
    let out = "",
      size = 0,
      at = start,
      untranslated = 0,
      stopped = false;
    const copy = (to: number) => {
      // Original bytes split at any UTF-8 boundary, like an original slice.
      if (to <= at) return true;
      const end = safeEnd(bytes, at, Math.min(to, at + (max - size)));
      if (end > at) {
        out += decoder.decode(bytes.subarray(at, end));
        size += end - at;
        at = end;
      }
      return at === to;
    };
    for (const span of spans) {
      if (span.start < at || span.end > selected.end_utf8) continue;
      if (!copy(span.payload)) {
        stopped = true;
        break;
      }
      const original = decoder.decode(bytes.subarray(span.payload, span.end));
      if (span.translation === null) {
        if (marks.machine_translation) untranslated++;
        continue; // kept original, copied with the following bytes
      }
      const prefix = decoder.decode(bytes.subarray(span.start, span.payload));
      // Bilingual keeps one heading line, the original; its translation
      // follows as plain text so the outline is not doubled.
      const piece =
        mode === "translation"
          ? span.translation
          : span.heading
            ? `${original}\n\n${span.translation.replace(/^\s*#{1,6}\s+/u, "")}`
            : `${original}\n\n${prefix}${span.translation}`;
      const n = Buffer.byteLength(piece);
      if (size + n > max) {
        if (at === start && !out)
          throw new DocumentReadError("document-budget");
        stopped = true;
        break;
      }
      out += piece;
      size += n;
      at = span.end;
    }
    if (!stopped) copy(selected.end_utf8);
    const end = at;
    if (end <= start) throw new DocumentReadError("document-budget");
    const covered = structure.segments.filter(
      (item) => item.start_utf8 >= start && item.end_utf8 <= end,
    );
    const partialSegment = structure.segments.some(
      (item) =>
        item.start_utf8 < end &&
        item.end_utf8 > start &&
        (item.start_utf8 < start || item.end_utf8 > end),
    );
    const truncated = end < selected.end_utf8;
    check(signal);
    return {
      document: readingRef(document),
      text_level: textLevel(document),
      selector,
      actual_range: { start_utf8: start, end_utf8: end },
      text: out,
      evidence: [],
      locations: covered.flatMap((x) => {
        const location = segmentLocation(x);
        return location ? [location] : [];
      }),
      related_resources: resource ? [resource] : [],
      truncated,
      continuation: truncated
        ? cursor("slice-translation", document, state, end)
        : null,
      capabilities: capabilities(document, structure),
      gaps: [
        ...gaps(document, structure),
        ...(partialSegment ? ["partial-segment" as const] : []),
      ],
      ...marks,
      untranslated_units: untranslated,
    };
  }
  resource(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("resource", value);
      const id = r.document_version_id;
      const resourceId = r.resource_id;
      const max = r.max_bytes;
      return this.version(id, signal, async (document) => {
        const resource = document.resources.find(
          (item) => item.resource_id === resourceId,
        );
        if (!resource) invalid();
        if (
          !/^(image\/(png|jpeg|gif|webp)|text\/plain)$/.test(
            resource.artifact.media_type,
          )
        )
          return {
            document: readingRef(document),
            text_level: textLevel(document),
            resource,
            bytes_base64: null,
            actual_range: null,
            truncated: false,
            continuation: null,
            gap: "resource-media-unsupported",
          };
        const start = cursorPosition(
          r.continuation,
          "resource",
          document,
          resourceId,
          0,
          resource.artifact.byte_size,
        );
        const snapshot = await this.database.documentVersion(id);
        const path = snapshot?.resource_artifact_paths[resource.reference];
        if (!path) throw new DocumentReadError("document-integrity");
        const bytes = await this.storage.withVerifiedArtifact(
          path,
          resource.artifact,
          async (chunks) => {
            const parts: Uint8Array[] = [];
            for await (const part of chunks) {
              check(signal);
              parts.push(part);
            }
            return Buffer.concat(parts.map((part) => Buffer.from(part)));
          },
        );
        const end = Math.min(bytes.length, start + max);
        const truncated = end < bytes.length;
        return {
          document: readingRef(document),
          text_level: textLevel(document),
          resource,
          bytes_base64: bytes.subarray(start, end).toString("base64"),
          actual_range: { start_byte: start, end_byte: end },
          truncated,
          continuation: truncated
            ? cursor("resource", document, resourceId, end)
            : null,
          gap: null,
        };
      });
    });
  }
  materialEvidence(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const r = request("material", value);
      const literature = r.literature_id;
      const asset = r.asset_id;
      check(signal);
      const located = await this.database.documentMaterial(literature, asset);
      if (!located) throw new DocumentReadError("material-missing");
      if (located.material.byte_size > MAX_MATERIAL_BYTES)
        throw new DocumentReadError("document-unsupported");
      try {
        await this.storage.withVerifiedArtifact(
          located.path,
          located.material.artifact,
          async (chunks) => {
            for await (const chunk of chunks) {
              void chunk;
              check(signal);
            }
          },
        );
      } catch (error) {
        if (error instanceof DocumentReadError) throw error;
        throw new DocumentReadError("document-integrity", { cause: error });
      }
      check(signal);
      return {
        evidence: parseEvidenceRef({
          schema_version: 1,
          target_kind: "material",
          locator_scheme: "material-file-v1",
          material: located.material,
          locator: { kind: "file" },
          content_sha256: located.material.asset_sha256,
        }),
        granularity: "file",
        gaps: ["page-location-unavailable", "field-location-unavailable"],
      };
    });
  }
  withResourceBytes<T>(
    value: unknown,
    consume: (
      document: DocumentRef,
      resource: DocumentResource,
      chunks: AsyncIterable<Uint8Array>,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.run(async () => {
      let selected;
      try {
        selected = parseDocumentResourceBytesRequest(value);
      } catch (error) {
        if (error instanceof ContractValidationError) return invalid();
        throw error;
      }
      let consumerError: unknown;
      let consumerFailed = false;
      try {
        return await this.version(
          selected.document_version_id,
          signal,
          async (document) => {
            const resource = document.resources.find(
              (item) => item.resource_id === selected.resource_id,
            );
            if (!resource) invalid();
            if (
              !/^image\/(png|jpeg|gif|webp)$/.test(
                resource.artifact.media_type,
              ) ||
              resource.artifact.byte_size > DOCUMENT_READ_MAX_RESOURCE_BYTES
            )
              throw new DocumentReadError("document-unsupported");
            const snapshot = await this.database.documentVersion(
              selected.document_version_id,
            );
            const path = snapshot?.resource_artifact_paths[resource.reference];
            if (
              !path ||
              snapshot?.version.representation_sha256 !==
                document.representation_sha256
            )
              throw new DocumentReadError("document-integrity");
            return this.storage.withVerifiedArtifact(
              path,
              resource.artifact,
              async (chunks) => {
                try {
                  return await consume(document, resource, {
                    async *[Symbol.asyncIterator]() {
                      try {
                        for await (const chunk of chunks) {
                          check(signal);
                          yield chunk;
                        }
                      } catch (error) {
                        if (error instanceof DocumentReadError) throw error;
                        throw new DocumentReadError(
                          signal?.aborted
                            ? "document-cancelled"
                            : "document-integrity",
                          { cause: error },
                        );
                      }
                    },
                  });
                } catch (error) {
                  consumerFailed = true;
                  consumerError = error;
                  throw error;
                }
              },
              signal,
            );
          },
        );
      } catch (error) {
        if (signal?.aborted)
          throw new DocumentReadError("document-cancelled", { cause: error });
        if (
          consumerFailed &&
          (error === consumerError ||
            (error instanceof DocumentReadError &&
              error.cause === consumerError))
        )
          throw consumerError;
        throw error;
      }
    });
  }
  private async locateMaterial(value: unknown, signal?: AbortSignal) {
    let selected;
    try {
      selected = parseDocumentMaterialBytesRequest(value);
    } catch (error) {
      if (error instanceof ContractValidationError) return invalid();
      throw error;
    }
    check(signal);
    const cacheKey = `${selected.literature_id}\0${selected.asset_id}\0${selected.asset_sha256}`;
    const versionBefore = this.currentAssetVersion();
    const cached =
      versionBefore >= 0 ? this.materialLocationCache.get(cacheKey) : undefined;
    if (
      cached &&
      cached.database === this.database &&
      cached.assetVersion === versionBefore
    ) {
      this.materialLocationCache.delete(cacheKey);
      this.materialLocationCache.set(cacheKey, cached);
      return cached.located;
    }
    const located = await this.database.documentMaterial(
      selected.literature_id,
      selected.asset_id,
    );
    if (!located) throw new DocumentReadError("material-missing");
    if (located.material.asset_sha256 !== selected.asset_sha256)
      throw new DocumentReadError("material-stale");
    if (located.material.byte_size > MAX_MATERIAL_BYTES)
      throw new DocumentReadError("document-unsupported");
    const versionAfter = this.currentAssetVersion();
    if (versionBefore >= 0 && versionAfter === versionBefore) {
      if (this.materialLocationCache.has(cacheKey)) {
        this.materialLocationCache.delete(cacheKey);
      } else if (
        this.materialLocationCache.size >= MAX_MATERIAL_LOCATION_CACHE_ENTRIES
      ) {
        const oldest = this.materialLocationCache.keys().next().value;
        if (oldest !== undefined) this.materialLocationCache.delete(oldest);
      }
      this.materialLocationCache.set(cacheKey, {
        database: this.database,
        assetVersion: versionAfter,
        located,
      });
    }
    return located;
  }
  withMaterialBytes<T>(
    value: unknown,
    consume: (
      material: DocumentMaterialRef,
      chunks: AsyncIterable<Uint8Array>,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.run(async () => {
      const located = await this.locateMaterial(value, signal);
      let consumerError: unknown;
      try {
        const result = await this.storage.withVerifiedArtifact(
          located.path,
          located.material.artifact,
          async (chunks) => {
            try {
              return await consume(located.material, {
                async *[Symbol.asyncIterator]() {
                  for await (const chunk of chunks) {
                    check(signal);
                    yield chunk;
                  }
                },
              });
            } catch (error) {
              consumerError = error;
              throw error;
            }
          },
          signal,
        );
        check(signal);
        return result;
      } catch (error) {
        if (error instanceof DocumentReadError) throw error;
        if (signal?.aborted)
          throw new DocumentReadError("document-cancelled", { cause: error });
        if (error === consumerError) throw error;
        throw new DocumentReadError("document-integrity", { cause: error });
      }
    });
  }
  /** The file stays open until the selected range or metadata response is checked. */
  withMaterialFile<T>(
    value: unknown,
    consume: (
      material: DocumentMaterialRef,
      chunks: FileRangeChunks,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.run(async () => {
      const { material, path } = await this.locateMaterial(value, signal);
      try {
        const result = await this.storage.withArtifactRanges(
          path,
          material.artifact,
          (read) => {
            check(signal);
            return consume(material, (offset, length) => {
              const chunks = read(offset, length);
              if (offset !== 0 || length !== material.byte_size) return chunks;
              return (async function* () {
                const digest = createHash("sha256");
                for await (const chunk of chunks) {
                  digest.update(chunk);
                  yield chunk;
                }
                if (digest.digest("hex") !== material.asset_sha256)
                  throw new DocumentReadError("document-integrity");
              })();
            });
          },
          signal,
        );
        check(signal);
        return result;
      } catch (error) {
        if (error instanceof DocumentReadError) throw error;
        throw new DocumentReadError(
          signal?.aborted ? "document-cancelled" : "document-integrity",
          { cause: error },
        );
      }
    });
  }
  resolveEvidence(value: unknown, signal?: AbortSignal) {
    return this.run(async () => {
      const wrapped =
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        "evidence" in value
          ? value
          : {
              evidence: value,
              max_bytes: DOCUMENT_READ_MAX_BYTES,
              continuation: null,
            };
      const raw = (wrapped as { evidence: unknown }).evidence;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const candidate = raw as Record<string, unknown>;
        const scheme =
          candidate.target_kind === "material"
            ? "material-file-v1"
            : candidate.target_kind === "document"
              ? "utf8-segment-v1"
              : null;
        if (
          candidate.schema_version !== 1 ||
          scheme === null ||
          candidate.locator_scheme !== scheme
        )
          throw new DocumentReadError("document-unsupported");
        if (
          candidate.target_kind === "material" &&
          typeof candidate.content_sha256 === "string" &&
          /^[a-f0-9]{64}$/.test(candidate.content_sha256) &&
          candidate.material &&
          typeof candidate.material === "object" &&
          candidate.content_sha256 !==
            (candidate.material as Record<string, unknown>).asset_sha256
        )
          throw new DocumentReadError("document-integrity");
      }
      const r = request("evidence", wrapped);
      const evidence = r.evidence;
      const maxBytes = r.max_bytes;
      const continuation = r.continuation;
      if (evidence.target_kind === "material") {
        if (continuation !== null) invalid();
        const result = await this.materialEvidenceInner(evidence, signal);
        check(signal);
        return { evidence, ...result };
      }
      return this.version(
        evidence.document_version_id,
        signal,
        async (document, bytes, structure) => {
          if (document.representation_sha256 !== evidence.representation_sha256)
            throw new DocumentReadError("document-integrity");
          const segment = structure.segments.find(
            (item) => item.segment_id === evidence.locator.segment_id,
          );
          if (!segment) invalid();
          const content = bytes.subarray(segment.start_utf8, segment.end_utf8);
          const contentHash = await sha256(content);
          check(signal);
          if (
            evidence.content_sha256 !== null &&
            evidence.content_sha256 !== contentHash
          )
            throw new DocumentReadError("document-integrity");
          if (
            evidence.page_region &&
            JSON.stringify(evidence.page_region) !==
              JSON.stringify(segmentPageRegion(segment))
          )
            throw new DocumentReadError("document-integrity");
          const location = segmentLocation(segment);
          const start = cursorPosition(
            continuation,
            "evidence",
            document,
            evidence.locator,
            segment.start_utf8,
            segment.end_utf8,
          );
          const end = safeEnd(
            bytes,
            start,
            Math.min(segment.end_utf8, start + maxBytes),
          );
          if (end <= start) invalid();
          const truncated = end < segment.end_utf8;
          check(signal);
          return {
            evidence,
            document: readingRef(document),
            text_level: textLevel(document),
            granularity: "segment",
            ...(location ? { location } : {}),
            target_range: {
              start_utf8: segment.start_utf8,
              end_utf8: segment.end_utf8,
            },
            actual_range: { start_utf8: start, end_utf8: end },
            text: decoder.decode(bytes.subarray(start, end)),
            content_sha256: contentHash,
            truncated,
            continuation: truncated
              ? cursor("evidence", document, evidence.locator, end)
              : null,
            gaps: gaps(document, structure),
          };
        },
      );
    });
  }
  locate(value: unknown, signal?: AbortSignal): Promise<DocumentLocateResult> {
    return this.run(async () => {
      const r = parseDocumentLocateRequest(value);
      return this.version(r.document_version_id, signal, async (d, b, s) =>
        locateDocumentQuote(readingRef(d), textLevel(d), b, s, r),
      );
    });
  }
  private async materialEvidenceInner(
    evidence: Extract<EvidenceRef, { target_kind: "material" }>,
    signal?: AbortSignal,
  ) {
    check(signal);
    const located = await this.database.documentMaterial(
      evidence.material.literature_id,
      evidence.material.asset_id,
    );
    if (!located) throw new DocumentReadError("material-missing");
    if (
      JSON.stringify(parseDocumentMaterialRef(located.material)) !==
      JSON.stringify(evidence.material)
    )
      throw new DocumentReadError("document-integrity");
    if (located.material.byte_size > MAX_MATERIAL_BYTES)
      throw new DocumentReadError("document-unsupported");
    try {
      await this.storage.withVerifiedArtifact(
        located.path,
        located.material.artifact,
        async (chunks) => {
          for await (const chunk of chunks) {
            void chunk;
            check(signal);
          }
        },
      );
    } catch (error) {
      if (error instanceof DocumentReadError) throw error;
      throw new DocumentReadError("document-integrity", { cause: error });
    }
    check(signal);
    return {
      material: located.material,
      granularity: "file",
      gaps: ["page-location-unavailable", "field-location-unavailable"],
    };
  }
}
