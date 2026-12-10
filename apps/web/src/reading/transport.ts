import type { TranslationLanguage } from "@sciretriever/contracts";
import {
  parseDocumentDraftDifferencesRequest,
  parseDocumentDraftDifferencesResult,
  parseDocumentReadResult,
  parseDocumentTranslationRequest,
  parseDocumentTranslationResult,
  parseDraftDifference,
  sha256,
  type DraftDifference,
  type DocumentMaterialRef,
  type DocumentReadingRef,
  type DocumentResource,
  type DocumentReadOperation,
  type DocumentReadRequestMap,
  type DocumentReadResultMap,
  type DocumentTranslationResult,
  type EvidenceRef,
  type LiteratureDetail,
} from "@sciretriever/contracts";
import type { ReadingContext } from "./contract.js";
import type { FixedSource } from "./source.js";
import { prefetchPdf as prefetchPdfStart } from "./pdf-bytes.js";
import { remember } from "./session-cache.js";

const operations: Record<DocumentReadOperation, string> = {
  default: "document-default",
  describe: "document-describe",
  outline: "document-outline",
  segments: "document-segments",
  resources: "document-resources",
  slice: "document-slice",
  resource: "document-resource",
  material: "material-evidence",
  evidence: "evidence-resolve",
};
/**
 * Session memory (spec 5.1), cleared when the page closes. A document version
 * never changes, so its reads are kept by version, least recently used out
 * first; verified PDF bytes are kept by `pdf-bytes.ts`. `describe` is not
 * kept: it also says whether the version has a translation and reading
 * layers, which building the paper publishes after the version (technical 04
 * §9.3), so a paper opened while it was being built would never show them.
 */
const versionReads = new Map<string, { value: unknown; size: number }>();
let versionReadSize = 0;
const VERSION_READ_LIMIT = 64 * 1024 * 1024;
const versionBound = new Set<DocumentReadOperation>([
  "outline",
  "segments",
  "resources",
  "slice",
]);
export async function readDocument<K extends DocumentReadOperation>(
  ctx: ReadingContext,
  kind: K,
  request: DocumentReadRequestMap[K],
): Promise<DocumentReadResultMap[K]> {
  // A stored translation is published after its version (ADR 0068): text read
  // from it is never kept, so a later read sees the translation as it is now.
  const translated =
    kind === "slice" &&
    ((request as DocumentReadRequestMap["slice"]).text ?? "original") !==
      "original";
  const key =
    versionBound.has(kind) &&
    !translated &&
    typeof (request as { document_version_id?: unknown })
      .document_version_id === "string"
      ? JSON.stringify([kind, request])
      : null;
  const cached = key ? versionReads.get(key) : undefined;
  if (key && cached) {
    versionReads.delete(key);
    versionReads.set(key, cached);
    return cached.value as DocumentReadResultMap[K];
  }
  const reply = await ctx.api.query(operations[kind], request, ctx.signal);
  const value = parseDocumentReadResult(kind, reply.result, request);
  if (key)
    versionReadSize = remember(
      versionReads,
      key,
      value as unknown,
      JSON.stringify(reply.result).length * 2,
      VERSION_READ_LIMIT,
      versionReadSize,
    );
  return value;
}
/** Drops a read its caller rejected, so a retry asks the server again. */
export function forgetDocumentRead<K extends DocumentReadOperation>(
  kind: K,
  request: DocumentReadRequestMap[K],
) {
  const key = JSON.stringify([kind, request]),
    entry = versionReads.get(key);
  if (!entry) return;
  versionReads.delete(key);
  versionReadSize -= entry.size;
}
/**
 * `prefetchPdf`: the PDF view is wanted, so the parts of it PDF.js reads
 * first start downloading as soon as the material is known (cold open);
 * the engine's own reads join them.
 *
 * `beforeText`: called once the material is known while the full text it
 * was published as is still to be found (`document-default`, `describe`).
 * The PDF view opens on that material, and the text's reads wait until
 * `beforeText` settles, so the PDF's first page waits on none of them and
 * shares no connection with them (spec 6.3).
 *
 * `language`: the reader's (ADR 0072), so the version's `describe` is the
 * one the reader asks for its translation too (one read, spec 5.1).
 */
export async function resolveReadingSources(
  ctx: ReadingContext,
  detail: LiteratureDetail,
  source: FixedSource | null,
  mode: "pdf" | "doc",
  options: {
    prefetchPdf?: boolean;
    beforeText?: (material: DocumentMaterialRef) => Promise<void>;
    language?: TranslationLanguage | null;
  } = {},
) {
  const params = new URL(location.href).searchParams,
    id = detail.literature.literature_id;
  const describe = (version: string) =>
    describeVersion(
      ctx,
      {
        document_version_id: version,
        ...(options.language ? { target_language: options.language } : {}),
      },
      "any",
    );
  let document: DocumentReadingRef | null = null,
    material: DocumentMaterialRef | null = null;
  if (source?.kind === "document" || params.has("document")) {
    const version =
      source?.kind === "document"
        ? source.document_version_id
        : params.get("document")!;
    document = (await describe(version)).document;
    material = document.source_material_ref;
    if (
      material.literature_id !== id ||
      (source?.kind === "document" &&
        (document.representation_sha256 !== source.representation_sha256 ||
          material.asset_id !== source.asset_id ||
          material.asset_sha256 !== source.asset_sha256))
    )
      throw new Error("固定文档与原来源不匹配，未使用默认材料替代。");
  } else if (source?.kind === "result") {
    throw new Error(
      "请从固定处理结果的证据打开原文，不能以当前默认材料替代历史输入。",
    );
  } else {
    const assetId = params.get("asset") ?? detail.primary_pdf?.asset.asset_id;
    const expectedHash =
      params.get("assetHash") ?? detail.primary_pdf?.asset.sha256;
    if (assetId) {
      const result = await readDocument(ctx, "material", {
        literature_id: id,
        asset_id: assetId,
      });
      if (result.evidence.target_kind !== "material")
        throw new Error("原始材料返回的数据无效，请刷新后重试");
      material = result.evidence.material;
      if (!expectedHash || material.asset_sha256 !== expectedHash)
        throw new Error("固定 PDF 与来源 hash 不匹配");
      if (options.prefetchPdf && material.literature_id === id)
        prefetchPdfStart(ctx, material);
    }
  }
  if (material && material.literature_id !== id)
    throw new Error("固定材料不属于当前文献");
  if (mode === "doc" && material && !document) {
    await options.beforeText?.(material);
    ctx.signal.throwIfAborted();
    const current = await readDocument(ctx, "default", {
      literature_id: id,
      asset_id: material.asset_id,
      asset_sha256: material.asset_sha256,
    });
    if (current.default)
      document = (await describe(current.default.document_version_id)).document;
  }
  if (material && document) {
    const original = document.source_material_ref;
    if (
      original.literature_id !== material.literature_id ||
      original.asset_id !== material.asset_id ||
      original.asset_sha256 !== material.asset_sha256 ||
      original.byte_size !== material.byte_size ||
      original.media_type !== material.media_type
    )
      throw new Error("固定文档与原始材料不匹配，未打开其他来源。");
  }
  return { material, document };
}
/**
 * One read several readers wait for. Each brings its own signal: one that
 * stops waiting leaves the read to the others, and the read stops only once
 * none waits for it.
 */
interface SharedRead<T> {
  readonly value: Promise<T>;
  join(signal?: AbortSignal): Promise<T>;
}
function sharedRead<T>(start: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let waiting = 0,
    settled = false;
  const value = start(controller.signal).finally(() => {
    settled = true;
  });
  value.catch(() => undefined);
  const read: SharedRead<T> = {
    value,
    join(signal) {
      if (settled || !signal) return value;
      if (signal.aborted) return Promise.reject(signal.reason as Error);
      waiting++;
      return new Promise<T>((resolve, reject) => {
        const leave = () => {
          waiting--;
          signal.removeEventListener("abort", stop);
        };
        const stop = () => {
          leave();
          if (!waiting && !settled) controller.abort(signal.reason);
          reject(signal.reason as Error);
        };
        signal.addEventListener("abort", stop, { once: true });
        value.then(
          (v) => {
            leave();
            resolve(v);
          },
          (error: unknown) => {
            leave();
            reject(error as Error);
          },
        );
      });
    },
  };
  return read;
}
/**
 * Reading-experience 5.1: a version's `describe` is not kept past an
 * opening of its paper, but within one it is asked once: the reads of the
 * opening share the answer for the version and language they ask about. An
 * opening is a paper shown in the reader, or read again there (`refresh`,
 * another language); `openReading` names it, and a new name forgets the
 * answers of the old one. A failed read is forgotten at once.
 */
let opening: string | null = null;
const described = new Map<
  string,
  SharedRead<DocumentReadResultMap["describe"]>
>();
export function openReading(name: string) {
  if (opening === name) return;
  opening = name;
  described.clear();
  currentAnnotations.clear();
}
/**
 * `language` "any": the reader needs the version's own facts (its material,
 * its text level), which an answer in any language carries, so one asked
 * in another language this opening serves. `fresh`: asked again (while a
 * translation is being made), the answer kept for the reads after it.
 */
export function describeVersion(
  ctx: Pick<ReadingContext, "api" | "signal">,
  request: DocumentReadRequestMap["describe"],
  language: "any" | "asked" = "asked",
  fresh = false,
): Promise<DocumentReadResultMap["describe"]> {
  const version = request.document_version_id,
    key = JSON.stringify([version, request.target_language ?? null]);
  if (!fresh) {
    const kept =
      described.get(key) ??
      (language === "any"
        ? [...described].find(
            ([k]) => (JSON.parse(k) as [string])[0] === version,
          )?.[1]
        : undefined);
    if (kept) return kept.join(ctx.signal);
  }
  const read = sharedRead((signal) =>
    ctx.api
      .query(operations.describe, request, signal)
      .then((reply) =>
        parseDocumentReadResult("describe", reply.result, request),
      ),
  );
  described.set(key, read);
  // A failure (a read no one waits for any more too) answers nothing later.
  read.value.catch(() => {
    if (described.get(key) === read) described.delete(key);
  });
  return read.join(ctx.signal);
}
/**
 * A version's structure annotation as the server sends it, page by page
 * (`document-annotation`; a page is at most 64 KB, the server's limit).
 * `annotationId` null asks for the version's current one, once an opening,
 * for every reader of it (the PDF's links in each view, the reading copy's,
 * the side panel's 结构); one named by its id never changes and is kept for
 * the session. A failed read is not kept.
 */
export interface AnnotationText {
  readonly annotation_id: string;
  readonly text: string;
}
const currentAnnotations = new Map<string, SharedRead<AnnotationText>>();
const namedAnnotations = new Map<
  string,
  { value: SharedRead<AnnotationText>; size: number }
>();
let namedAnnotationSize = 0;
export function readAnnotationText(
  ctx: Pick<ReadingContext, "api" | "signal">,
  version: string,
  annotationId: string | null,
): Promise<AnnotationText> {
  const key = JSON.stringify([version, annotationId]);
  const kept = annotationId
    ? namedAnnotations.get(key)?.value
    : currentAnnotations.get(key);
  if (kept) return kept.join(ctx.signal);
  const read = sharedRead(async (signal): Promise<AnnotationText> => {
    let continuation: string | null = null,
      annotation = annotationId,
      text = "";
    do {
      const reply = await ctx.api.query(
        "document-annotation",
        {
          document_version_id: version,
          annotation_id: annotation,
          field: "all",
          max_bytes: 65536,
          continuation,
        },
        signal,
      );
      const r = reply.result as Record<string, unknown> | null;
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.text !== "string" ||
        typeof r.annotation_id !== "string"
      )
        throw new Error("章节注释返回的数据无效，请刷新后重试");
      if (annotation && annotation !== r.annotation_id)
        throw new Error("章节版本变化");
      annotation = r.annotation_id;
      text += r.text;
      if (text.length > 16 * 1024 * 1024)
        throw new Error("章节数据过大，请通过 CLI 分页读取");
      continuation = typeof r.continuation === "string" ? r.continuation : null;
    } while (continuation);
    return { annotation_id: annotation!, text };
  });
  if (annotationId)
    namedAnnotationSize = remember(
      namedAnnotations,
      key,
      read,
      0,
      VERSION_READ_LIMIT,
      namedAnnotationSize,
    );
  else currentAnnotations.set(key, read);
  read.value.then(
    (value) => {
      // Kept under the id it names, sized now that it is known.
      const named = JSON.stringify([version, value.annotation_id]),
        entry = namedAnnotations.get(named);
      if (entry && entry.value !== read) return;
      namedAnnotationSize = remember(
        namedAnnotations,
        named,
        read,
        value.text.length * 2,
        VERSION_READ_LIMIT,
        namedAnnotationSize,
      );
    },
    () => {
      const entry = namedAnnotations.get(key);
      if (entry?.value === read) {
        namedAnnotations.delete(key);
        namedAnnotationSize -= entry.size;
      }
      if (currentAnnotations.get(key) === read) currentAnnotations.delete(key);
    },
  );
  return read.join(ctx.signal);
}
/** One whole picture of a fixed document version, checked against its header and hash. */
export async function readResourceBytes(
  ctx: ReadingContext,
  document: DocumentReadingRef,
  resource: DocumentResource,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await ctx.api.fetch(
    "/api/v1/query/document-resource-bytes",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        protocol_version: 1,
        request: {
          document_version_id: document.document_version_id,
          resource_id: resource.resource_id,
        },
      }),
      signal: ctx.signal,
    },
  );
  // A refused read shows the reader's general "unreadable" message.
  if (!response.ok) throw new Error("document-resource-unavailable");
  const header = (name: string) => response.headers.get(name);
  if (
    header("Content-Type")?.split(";")[0] !== resource.artifact.media_type ||
    header("x-sciretriever-document-version-id") !==
      document.document_version_id ||
    header("x-sciretriever-representation-sha256") !==
      document.representation_sha256 ||
    header("x-sciretriever-resource-id") !== resource.resource_id ||
    header("x-sciretriever-resource-sha256") !== resource.artifact.sha256 ||
    header("x-sciretriever-byte-size") !== String(resource.artifact.byte_size)
  )
    throw new Error("图片响应与固定文档不一致");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("图片响应无字节");
  const bytes = new Uint8Array(resource.artifact.byte_size);
  let offset = 0;
  try {
    for (;;) {
      ctx.signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > bytes.length)
        throw new Error("图片响应超过声明大小");
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  // A stream cut short by a failed end-of-read check never shows as a picture.
  if (
    offset !== bytes.length ||
    (await sha256(bytes)) !== resource.artifact.sha256
  )
    throw new Error("图片完整性校验失败");
  ctx.signal.throwIfAborted();
  return bytes;
}

export interface EvidencePageCursor {
  continuation: string | null;
  expectedStart: number | null;
}
/** Continuations are bound both to the evidence identity and the preceding byte range. */
export async function readEvidencePage(
  ctx: ReadingContext,
  evidence: EvidenceRef,
  cursor: EvidencePageCursor,
) {
  const result = await readDocument(ctx, "evidence", {
    evidence,
    max_bytes: 65536,
    continuation: cursor.continuation,
  });
  if (
    cursor.expectedStart !== null &&
    result.actual_range?.start_utf8 !== cursor.expectedStart
  )
    throw new Error("证据续读范围不连续，已读取内容仍保留。");
  return result;
}
export function nextEvidencePage(
  result: DocumentReadResultMap["evidence"],
): EvidencePageCursor | null {
  return result.continuation
    ? {
        continuation: result.continuation,
        expectedStart: result.actual_range?.end_utf8 ?? null,
      }
    : null;
}
/**
 * Reading-experience 2.5: the saved differences of one draft segment
 * (`draft-differences`, technical 04 §8.3), collected through its
 * continuations. Reading forms nothing and compares nothing again.
 */
export async function readDraftDifferences(
  ctx: ReadingContext,
  documentVersionId: string,
  segmentId: string,
): Promise<readonly DraftDifference[]> {
  const bytes: Uint8Array[] = [];
  let continuation: string | null = null;
  do {
    const request = parseDocumentDraftDifferencesRequest({
      document_version_id: documentVersionId,
      segment_id: segmentId,
      max_bytes: 65536,
      continuation,
    });
    const reply = await ctx.api.query(
      "document-draft-differences",
      request,
      ctx.signal,
    );
    const part = parseDocumentDraftDifferencesResult(reply.result, request);
    bytes.push(new TextEncoder().encode(part.text));
    continuation = part.continuation;
  } while (continuation);
  const all = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of bytes) {
    all.set(b, at);
    at += b.length;
  }
  const list: unknown = JSON.parse(new TextDecoder().decode(all));
  if (!Array.isArray(list))
    throw new Error("未校对全文的差异返回的数据无效，请刷新后重试");
  return list.map((item) => parseDraftDifference(item));
}
/**
 * Reading-experience 9: the stored translation of a fixed version, unit by
 * unit (`document-translation`, technical 04 §9.6), every page of it. Not kept
 * in the session memory: a version's translation is published after it.
 */
export async function readDocumentTranslation(
  ctx: ReadingContext,
  documentVersionId: string,
  onPage?: (page: DocumentTranslationResult) => void,
  /** The reader's language (ADR 0072); absent reads the library's own. */
  language?: TranslationLanguage | null,
): Promise<DocumentTranslationResult["units"]> {
  const units: DocumentTranslationResult["units"][number][] = [];
  let cursor: string | null = null;
  do {
    const request = parseDocumentTranslationRequest({
      document_version_id: documentVersionId,
      section_id: null,
      limit: 200,
      cursor,
      ...(language ? { target_language: language } : {}),
    });
    const reply = await ctx.api.query(
      "document-translation",
      request,
      ctx.signal,
    );
    const page = parseDocumentTranslationResult(reply.result, request);
    if (page.document.document_version_id !== documentVersionId)
      throw new Error("译文与固定文档版本不一致");
    units.push(...page.units);
    onPage?.(page);
    cursor = page.next_cursor;
  } while (cursor);
  return units;
}
