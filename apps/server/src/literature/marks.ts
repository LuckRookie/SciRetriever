import { randomUUID } from "node:crypto";
import {
  MARK_LIMITS,
  marksMarkdown,
  parseAsset,
  parseLiteratureId,
  parseMarkTarget,
  type Asset,
  type DocumentLocateRequest,
  type DocumentLocateResult,
  type MarkCreateAmbiguousResult,
  type MarkTarget,
  parseMarkOperation,
  parseReadingMark,
  type LiteratureDetail,
  type ReadingMark,
} from "@sciretriever/contracts";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { activityContext } from "../logging/activity.js";

/** Count pages of a verified PDF artifact using the shared PDF acceptor. */
export async function countPdfArtifactPages(
  withArtifact: <T>(
    asset: Asset,
    consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
    options: { readonly maxBytes: number; readonly signal?: AbortSignal },
  ) => Promise<T>,
  accept: (
    bytes: Buffer,
    maxPages: number,
    signal?: AbortSignal,
  ) => Promise<{ readonly page_count: number }>,
  asset: Asset,
  signal?: AbortSignal,
): Promise<number> {
  const accepted = await withArtifact(
    asset,
    async (chunks) => {
      const bytes: Uint8Array[] = [];
      for await (const chunk of chunks) {
        signal?.throwIfAborted();
        bytes.push(chunk);
      }
      return accept(Buffer.concat(bytes), 20000, signal);
    },
    { maxBytes: 256 * 1024 * 1024, ...(signal ? { signal } : {}) },
  );
  return accepted.page_count;
}

export class MarkError extends Error {
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  constructor(
    readonly code: string,
    options?: ErrorOptions & {
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(code, options);
    this.details = options?.details;
  }
}
type Detail = (id: string) => Promise<LiteratureDetail>;
/** “Chen 等 · 期刊 · 2025 · doi:…”, the citation line an export starts with. */
function byline(detail: LiteratureDetail): string {
  const m = detail.literature.metadata;
  const authors = m.authors.map((a) => a.display_name);
  const doi = m.identifiers.find((i) => i.namespace === "doi")?.value;
  return [
    authors.length > 3
      ? `${authors.slice(0, 3).join(", ")} 等`
      : authors.join(", ") || null,
    m.venue,
    m.publication_year === null ? null : String(m.publication_year),
    doi ? `doi:${doi}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
/**
 * A person's highlights, region captures and notes (ADR 0046). They are user
 * data about a paper and never change the paper's own facts.
 */
export class MarkService {
  constructor(
    private readonly database: SqliteWorker,
    private readonly detail: Detail,
    private readonly pageCount:
      | ((asset: Asset, signal?: AbortSignal) => Promise<number>)
      | null,
    private readonly locateQuote:
      | ((
          request: DocumentLocateRequest,
          signal?: AbortSignal,
        ) => Promise<DocumentLocateResult>)
      | null = null,
  ) {}
  async query(value: unknown, signal?: AbortSignal) {
    const command = parseMarkOperation(value);
    if (command.operation !== "list" && command.operation !== "export")
      throw new MarkError("mark-read-operation-invalid");
    const listed = (await this.database.marks(command, signal)) as {
      items: unknown[];
    };
    const items = listed.items.map(parseReadingMark);
    if (command.operation === "list") return { items };
    if (command.request.format === "json")
      return { format: "json", content: JSON.stringify({ items }, null, 2) };
    const detail = await this.detail(command.request.literature_id);
    return {
      format: "markdown",
      content: marksMarkdown(
        {
          title: detail.literature.metadata.title ?? "未命名文献",
          byline: byline(detail),
        },
        items,
      ),
    };
  }
  async checkAnchor(
    literatureId: string,
    target: MarkTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.database.marks(
      {
        operation: "check-anchor",
        request: {
          literature_id: parseLiteratureId(literatureId),
          target: parseMarkTarget(target),
        },
      },
      signal,
    );
  }
  async manage(value: unknown, signal?: AbortSignal): Promise<ReadingMark> {
    const out = await this.manageOrCandidates(value, signal);
    if ("ambiguous" in out && out.ambiguous)
      throw new MarkError("mark-quote-ambiguous", {
        details: {
          document_version_id: out.document_version_id,
          total_matches: out.total_matches,
          ...(out.truncated ? { truncated: true } : {}),
          candidates: out.candidates,
        },
      });
    return out as ReadingMark;
  }
  async manageOrCandidates(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<ReadingMark | MarkCreateAmbiguousResult> {
    const command = parseMarkOperation(value, { allowQuoteOnly: true });
    if (
      command.operation === "create" &&
      command.request.kind === "highlight" &&
      !command.request.pdf &&
      !command.request.document
    ) {
      if (!this.locateQuote) throw new MarkError("mark-write-unavailable");
      const detail = await this.detail(command.request.literature_id);
      const documentVersionId =
        command.request.document_version_id ??
        detail.primary_pdf?.default_text?.document_version_id ??
        null;
      if (!documentVersionId) throw new MarkError("mark-document-missing");
      const located = await this.locateQuote(
        {
          document_version_id: documentVersionId,
          quote: command.request.quote,
          prefix: command.request.quote_prefix,
          suffix: command.request.quote_suffix,
        },
        signal,
      );
      if (
        located.document.source_material_ref.literature_id !==
        command.request.literature_id
      )
        throw new MarkError("mark-anchor-invalid");
      if (located.matches.length === 0)
        throw new MarkError("mark-quote-not-found", {
          details: {
            document_version_id: documentVersionId,
            closest: located.closest,
          },
        });
      if (located.ambiguous || located.matches.length > 1)
        return {
          created: false,
          ambiguous: true,
          document_version_id: documentVersionId,
          total_matches: located.total_matches,
          ...(located.truncated ? { truncated: true } : {}),
          candidates: located.matches.map((m) => ({
            start_utf8: m.start_utf8,
            end_utf8: m.end_utf8,
            matched_text: m.matched_text,
            prefix_context: m.prefix_context,
            suffix_context: m.suffix_context,
            sentence: m.sentence,
            document: m.document,
          })),
        };
      const match = located.matches[0]!;
      if (
        Buffer.byteLength(match.matched_text, "utf8") !==
        match.end_utf8 - match.start_utf8
      )
        throw new MarkError("mark-anchor-invalid");
      const { document_version_id: _omitted, ...rest } = command.request;
      void _omitted;
      return this.manageForIntake(
        {
          operation: "create",
          request: {
            ...rest,
            quote: match.matched_text,
            quote_prefix:
              rest.quote_prefix ||
              match.prefix_context.slice(-MARK_LIMITS.context),
            quote_suffix:
              rest.quote_suffix ||
              match.suffix_context.slice(0, MARK_LIMITS.context),
            document: match.document,
          },
        },
        undefined,
        signal,
      );
    }
    return this.manageForIntake(value, undefined, signal);
  }
  /** Internal annotation-import port; batch attribution is never a wire field. */
  async manageForIntake(
    value: unknown,
    intakeBatchId?: string,
    signal?: AbortSignal,
  ): Promise<ReadingMark> {
    const command = parseMarkOperation(value);
    if (command.operation === "list" || command.operation === "export")
      throw new MarkError("mark-write-operation-invalid");
    let page_count: number | undefined;
    if (command.operation === "place" && "pdf" in command.request.target) {
      const asset = parseAsset(
        await this.database.marks({ ...command, check_only: true }, signal),
      );
      if (!this.pageCount) throw new MarkError("mark-write-unavailable");
      try {
        page_count = await this.pageCount(asset, signal);
      } catch (error) {
        throw new MarkError(
          signal?.aborted ? "mark-cancelled" : "mark-anchor-invalid",
          { cause: error },
        );
      }
    }
    return parseReadingMark(
      await this.database.marks(
        {
          ...command,
          ...(page_count === undefined ? {} : { page_count }),
          actor: activityContext().actor,
          ...(intakeBatchId ? { intake_batch_id: intakeBatchId } : {}),
          now: new Date().toISOString(),
          ...(command.operation === "create" ? { mark_id: randomUUID() } : {}),
        },
        signal,
      ),
    );
  }
}
