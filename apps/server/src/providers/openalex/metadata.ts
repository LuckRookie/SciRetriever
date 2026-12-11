import { parseProviderObservation } from "../shared/metadata-values.js";
import {
  arxivIdFromDataCiteDoi,
  canonicalJsonBytes,
  dataCiteDoiFromArxivId,
  parseIdentifier,
  sha256,
  type MetadataObservation,
  type ProviderLiteratureKey,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type {
  MetadataLookupPort,
  ProviderRelationObservation,
  RawItemSession,
  ReferenceQueryContext,
  ReferenceQueryPort,
  TopicSearchPort,
  TopicSearchQuery,
} from "../../metadata/ports.js";
import type { MetadataTransport } from "../shared/metadata-transport.js";
import {
  JsonMetadataAdapter,
  type MetadataRecordDecoder,
} from "../shared/metadata-transport.js";
import { services } from "./definition.js";
export interface OpenAlexAdapterOptions {
  readonly transport: MetadataTransport;
  readonly origin?: string;
  readonly pageSize?: number;
  readonly observationId?: () => string | Promise<string>;
  readonly provenanceId?: () => string | Promise<string>;
  readonly clock?: () => string;
}
const object = (value: unknown, message: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(message);
  return value as Record<string, unknown>;
};
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const list = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          !!item && typeof item === "object" && !Array.isArray(item),
      )
    : [];
const safeUrl = (value: unknown): string | null => {
  const candidate = text(value);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams.keys()].some((key) =>
        /(?:token|key|secret|sig|auth|password|cookie)/iu.test(key),
      )
    )
      return null;
    return url.toString();
  } catch {
    return null;
  }
};
function page(
  value: unknown,
  lookup: boolean,
): {
  readonly items: readonly unknown[];
  readonly next: string | null;
} {
  const root = object(value, "OpenAlex response is invalid");
  if (lookup) return { items: [root], next: null };
  if (!Array.isArray(root.results))
    throw new Error("OpenAlex results are invalid");
  const meta = object(root.meta, "OpenAlex page metadata is invalid");
  if (
    meta.next_cursor !== null &&
    meta.next_cursor !== undefined &&
    text(meta.next_cursor) === null
  )
    throw new Error("OpenAlex next cursor is invalid");
  const nextCursor = text(meta.next_cursor);
  const next = nextCursor ? `cursor:${nextCursor}` : null;
  return {
    items: root.results,
    next,
  };
}
function observation(
  record: Record<string, unknown>,
  options: {
    readonly observationId: string;
    readonly provenanceId: string;
    readonly observedAt: string;
    readonly inputSha256: string;
    readonly parametersSha256: string;
  },
): MetadataObservation {
  const sourceRecordId = text(record.id);
  if (!sourceRecordId) throw new Error("OpenAlex record has no id");
  const doi =
    text(record.doi)?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "") ?? null;
  const primary =
    record.primary_location &&
    typeof record.primary_location === "object" &&
    !Array.isArray(record.primary_location)
      ? (record.primary_location as Record<string, unknown>)
      : {};
  const source =
    primary.source &&
    typeof primary.source === "object" &&
    !Array.isArray(primary.source)
      ? (primary.source as Record<string, unknown>)
      : {};
  const biblio =
    record.biblio &&
    typeof record.biblio === "object" &&
    !Array.isArray(record.biblio)
      ? (record.biblio as Record<string, unknown>)
      : {};
  const authors = list(record.authorships).flatMap((item) => {
    const person =
      item.author &&
      typeof item.author === "object" &&
      !Array.isArray(item.author)
        ? (item.author as Record<string, unknown>)
        : {};
    const display = text(person.display_name);
    return display
      ? [
          {
            kind: "person" as const,
            display_name: display,
            given_name: null,
            family_name: display.split(/\s+/u).at(-1) ?? display,
            orcid:
              text(person.orcid)?.replace(/^https?:\/\/orcid\.org\//iu, "") ??
              null,
            affiliations: [],
          },
        ]
      : [];
  });
  const subject_terms = list(record.concepts)
    .filter(
      (item) =>
        typeof item.score === "number" &&
        item.score >= 0.3 &&
        typeof item.level === "number" &&
        item.level >= 1,
    )
    .sort((a, b) => Number(b.score) - Number(a.score))
    .flatMap((item) => {
      const value = text(item.display_name);
      return value ? [value] : [];
    })
    .slice(0, 8);
  const oa =
    record.open_access &&
    typeof record.open_access === "object" &&
    !Array.isArray(record.open_access)
      ? (record.open_access as Record<string, unknown>)
      : {};
  const bestLocation =
    record.best_oa_location &&
    typeof record.best_oa_location === "object" &&
    !Array.isArray(record.best_oa_location)
      ? (record.best_oa_location as Record<string, unknown>)
      : {};
  const location = bestLocation.pdf_url ?? oa.oa_url;
  const pdf = safeUrl(location);

  const arxivFromDoi = doi ? arxivIdFromDataCiteDoi(doi) : null;
  const versionRole = arxivFromDoi
    ? ("preprint" as const)
    : ("published" as const);
  const identifiers = doi
    ? arxivFromDoi
      ? [{ namespace: "doi", value: doi }, arxivFromDoi]
      : [{ namespace: "doi", value: doi }]
    : [{ namespace: "openalex", value: sourceRecordId }];
  const linkedArxiv = arxivFromDoi ? null : openAlexLinkedArxiv(record);
  const versionLinks: readonly ProviderLiteratureKey[] = linkedArxiv
    ? [{ record_id: null, identifiers: [linkedArxiv] }]
    : [];

  return parseProviderObservation({
    observation_id: options.observationId,
    provenance: {
      provenance_id: options.provenanceId,
      source_kind: "metadata-provider",
      source_name: "openalex",
      source_record_id: sourceRecordId,
      observed_at: options.observedAt,
      input_sha256: options.inputSha256,
      parameters_sha256: options.parametersSha256,
    },
    source_type: text(record.type),
    metadata: {
      title: text(record.title),
      authors,
      abstract: null,
      publication_date: text(record.publication_date),
      publication_year: record.publication_year,
      language: text(record.language),
      venue: text(source.display_name),
      publisher: null,
      volume: text(biblio.volume),
      issue: text(biblio.issue),
      pages:
        [text(biblio.first_page), text(biblio.last_page)]
          .filter(Boolean)
          .join("-") || null,
      identifiers,
      keywords: [],
      subject_terms,
    },
    version_role: versionRole,
    version_links: versionLinks,
    declared_keywords: [],
    reference_texts: [],
    reference_count: Array.isArray(record.referenced_works)
      ? record.referenced_works.length
      : null,
    cited_by_count: record.cited_by_count,
    asset_hints: pdf
      ? [
          {
            url: pdf,
            kind: "direct-file",
            media_type: "application/pdf",
            asset_role: "primary-pdf",
            version_role: versionRole,
            access_status: "open",
            license: null,
          },
        ]
      : [],
  });
}
function size(value: number | undefined): number {
  const result = value ?? 100;
  if (!Number.isSafeInteger(result) || result < 1 || result > 200)
    throw new TypeError("OpenAlex page size is invalid");
  return result;
}

function openAlexLinkedArxiv(
  record: Record<string, unknown>,
): { readonly namespace: "arxiv"; readonly value: string } | null {
  const ids =
    record.ids && typeof record.ids === "object" && !Array.isArray(record.ids)
      ? (record.ids as Record<string, unknown>)
      : null;
  const rawArxiv = ids ? text(ids.arxiv) : null;
  if (!rawArxiv) return null;
  try {
    const parsed = parseIdentifier({ namespace: "arxiv", value: rawArxiv });
    return { namespace: "arxiv", value: parsed.value.toLowerCase() };
  } catch {
    return null;
  }
}

function workKey(record: Record<string, unknown>): {
  readonly record_id: string | null;
  readonly identifiers: readonly { namespace: string; value: string }[];
} {
  const recordId = text(record.id);
  const doi = text(record.doi)?.replace(
    /^https?:\/\/(?:dx\.)?doi\.org\//iu,
    "",
  );
  return {
    record_id: recordId,
    identifiers: doi ? [{ namespace: "doi", value: doi.toLowerCase() }] : [],
  };
}

function openAlexWorkId(key: {
  readonly record_id: string | null;
}): string | null {
  const value = key.record_id?.trim();
  if (!value) return null;
  const match = /(?:^|\/)((?:W|w)[A-Za-z0-9]+)$/u.exec(value);
  return match?.[1] ? match[1].toUpperCase() : null;
}

function referenceKey(value: unknown): {
  readonly record_id: string | null;
  readonly identifiers: readonly { namespace: string; value: string }[];
} | null {
  const raw = text(value);
  if (!raw) return null;
  const id = raw.startsWith("http") ? raw : `https://openalex.org/${raw}`;
  if (!openAlexWorkId({ record_id: id })) return null;
  return { record_id: id, identifiers: [] };
}

function openAlexLookupId(key: ProviderLiteratureKey): string {
  if (key.record_id) {
    const workId = openAlexWorkId(key);
    if (workId) return workId;
    throw new TypeError("OpenAlex record id is invalid");
  }
  for (const namespace of ["doi", "pmid", "pmcid"] as const) {
    const identifier = key.identifiers.find(
      (item) => item.namespace === namespace,
    );
    if (identifier) return `${namespace}:${identifier.value}`;
  }
  const arxiv = key.identifiers.find((item) => item.namespace === "arxiv");
  if (arxiv) {
    const doi = dataCiteDoiFromArxivId(arxiv.value);
    if (!doi) throw new TypeError("OpenAlex arXiv id is invalid");
    return `doi:${doi}`;
  }
  throw new TypeError("OpenAlex lookup key is unsupported");
}

function keysOverlap(
  left: ProviderLiteratureKey,
  right: ProviderLiteratureKey,
): boolean {
  const leftWork = openAlexWorkId(left);
  const rightWork = openAlexWorkId(right);
  if (leftWork && rightWork && leftWork === rightWork) return true;
  if (left.record_id && right.record_id && left.record_id === right.record_id)
    return true;
  return left.identifiers.some((identifier) =>
    right.identifiers.some(
      (candidate) =>
        candidate.namespace === identifier.namespace &&
        candidate.value.toLowerCase() === identifier.value.toLowerCase(),
    ),
  );
}

type ReferenceTask = {
  readonly kind: "references" | "cited-by";
  readonly anchor: {
    readonly record_id: string | null;
    readonly identifiers: readonly { namespace: string; value: string }[];
  };
  readonly request_id: string;
  readonly work_id: string | null;
};
type RawReference = {
  readonly record: unknown;
  readonly task: ReferenceTask;
};

/**
 * Strips OpenAlex search-syntax metacharacters (wildcards, fuzzy/boost/pipe/
 * bracket operators, and unbalanced quotes or parentheses) that make OpenAlex
 * `/works?search=...` return HTTP 400.
 */
export function sanitizeOpenAlexSearchQuery(query: string): string {
  let sanitized = query.replace(/[*?~^\\|{}[\]<>∗＊]/gu, " ");
  if ((sanitized.match(/"/gu)?.length ?? 0) % 2 !== 0)
    sanitized = sanitized.replace(/"/gu, " ");
  let depth = 0;
  let balanced = true;
  for (const ch of sanitized) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) {
        balanced = false;
        break;
      }
    }
  }
  if (!balanced || depth !== 0) sanitized = sanitized.replace(/[()]/gu, " ");
  return sanitized.replace(/\s+/gu, " ").trim();
}

export class OpenAlexRestAdapter
  implements TopicSearchPort, MetadataLookupPort, ReferenceQueryPort
{
  readonly provider_name = "openalex" as const;
  private readonly origin: URL;
  private readonly pageSize: number;
  private readonly observationId: () => string | Promise<string>;
  private readonly provenanceId: () => string | Promise<string>;
  private readonly clock: () => string;
  constructor(private readonly options: OpenAlexAdapterOptions) {
    this.origin = new URL(
      options.origin ?? services["openalex-works"].endpoint,
    );
    if (
      this.origin.protocol !== "https:" ||
      this.origin.username ||
      this.origin.password
    )
      throw new TypeError("OpenAlex origin must be HTTPS");
    this.pageSize = size(options.pageSize);
    this.observationId = options.observationId ?? randomUUID;
    this.provenanceId = options.provenanceId ?? randomUUID;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }
  open_topic_search(
    query: TopicSearchQuery,
    scan_limit?: number,
  ): RawItemSession {
    if (
      scan_limit !== undefined &&
      (!Number.isSafeInteger(scan_limit) || scan_limit < 1)
    )
      throw new TypeError("OpenAlex scan limit must be a positive integer");
    return this.session(
      false,
      sanitizeOpenAlexSearchQuery(query.query),
      scan_limit,
    );
  }
  open_lookup(key: ProviderLiteratureKey): RawItemSession {
    return this.session(true, openAlexLookupId(key));
  }

  open_reference_query(query: ReferenceQueryContext): RawItemSession {
    if (!Array.isArray(query.keys) || query.keys.length === 0)
      throw new TypeError("OpenAlex reference key is empty");
    const kinds: readonly ("references" | "cited-by")[] =
      query.direction === "references"
        ? ["references"]
        : query.direction === "cited-by"
          ? ["cited-by"]
          : ["references", "cited-by"];
    const tasks: ReferenceTask[] = [];
    for (const key of query.keys) {
      const requestId = openAlexLookupId(key);
      const workId = openAlexWorkId(key);
      for (const kind of kinds) {
        if (kind === "cited-by" && !workId)
          throw new TypeError(
            "OpenAlex cited-by query requires an OpenAlex work id",
          );
        tasks.push({
          kind,
          anchor: key,
          request_id: requestId,
          work_id: workId,
        });
      }
    }
    let taskIndex = 0;
    let cursor: string | null = null;
    let items: readonly RawReference[] = [];
    let index = 0;
    let exhausted = false;
    return {
      pull_raw_item: async () => {
        if (index < items.length) {
          const raw_item = items[index++]!;
          return {
            raw_item,
            buffered_next: index < items.length,
            source_exhausted_after: exhausted && index === items.length,
          };
        }
        while (taskIndex < tasks.length) {
          const task = tasks[taskIndex]!;
          if (task.kind === "references") {
            const url = new URL(
              `${this.origin.toString().replace(/\/$/u, "")}/works/${encodeURIComponent(task.request_id)}`,
            );
            url.searchParams.set(
              "select",
              "id,doi,title,publication_year,publication_date,type,language,primary_location,biblio,authorships,concepts,referenced_works,referenced_works_count,cited_by_count,best_oa_location",
            );
            const result = await this.options.transport.request(url.toString());
            const root = object(
              result,
              "OpenAlex reference response is invalid",
            );
            items = [{ record: root, task }];
            index = 0;
            taskIndex += 1;
            cursor = null;
            exhausted = taskIndex >= tasks.length;
            const raw_item = items[index++]!;
            return { raw_item, source_exhausted_after: exhausted };
          }
          const url = new URL(
            `${this.origin.toString().replace(/\/$/u, "")}/works`,
          );
          url.searchParams.set("filter", `cites:${task.work_id!}`);
          url.searchParams.set("per_page", String(this.pageSize));
          const requestedCursor = cursor ?? "*";
          url.searchParams.set("cursor", requestedCursor);
          url.searchParams.set(
            "select",
            "id,doi,title,publication_year,publication_date,type,language,primary_location,biblio,authorships,concepts,referenced_works,referenced_works_count,cited_by_count,best_oa_location",
          );
          const result = page(
            await this.options.transport.request(url.toString()),
            false,
          );
          if (result.items.length > this.pageSize)
            throw new Error("OpenAlex cited-by page is too large");
          const returnedCursor = result.next?.startsWith("cursor:")
            ? result.next.slice("cursor:".length)
            : null;
          if (returnedCursor === requestedCursor)
            throw new Error("OpenAlex cited-by pagination made no progress");
          if (!result.items.length) {
            if (returnedCursor)
              throw new Error("OpenAlex empty cited-by page has a cursor");
            taskIndex += 1;
            cursor = null;
            continue;
          }
          items = result.items.map((record) => ({ record, task }));
          index = 0;
          if (returnedCursor) {
            cursor = returnedCursor;
            exhausted = false;
          } else {
            cursor = null;
            taskIndex += 1;
            exhausted = taskIndex >= tasks.length;
          }
          const raw_item = items[index++]!;
          return {
            raw_item,
            buffered_next: index < items.length,
            source_exhausted_after: exhausted && index === items.length,
          };
        }
        return null;
      },
      convert_raw_item: async (raw_item) => {
        if (
          !raw_item ||
          typeof raw_item !== "object" ||
          Array.isArray(raw_item)
        )
          throw new Error("OpenAlex reference record is invalid");
        const envelope = raw_item as RawReference;
        const record = object(
          envelope.record,
          "OpenAlex reference record is invalid",
        );
        const task = envelope.task;
        const metadata = await observation(record, {
          observationId: await this.observationId(),
          provenanceId: await this.provenanceId(),
          observedAt: this.clock(),
          inputSha256: await sha256(canonicalJsonBytes(record)),
          parametersSha256: await sha256(
            canonicalJsonBytes({ kind: task.kind, work_id: task.work_id }),
          ),
        });
        const current = workKey(record);
        const relationPairs: readonly [typeof current, typeof current][] =
          task.kind === "cited-by"
            ? [[current, task.anchor]]
            : Array.isArray(record.referenced_works)
              ? record.referenced_works
                  .map(referenceKey)
                  .filter(
                    (
                      item,
                    ): item is {
                      readonly record_id: string;
                      readonly identifiers: readonly {
                        namespace: string;
                        value: string;
                      }[];
                    } => item !== null,
                  )
                  .map((target) => [task.anchor, target] as const)
              : [];
        const relations: ProviderRelationObservation[] = relationPairs
          .filter(([citing, cited]) => !keysOverlap(citing, cited))
          .map(([citing, cited]) => ({
            observation_id: randomUUID(),
            provenance: metadata.provenance,
            citing,
            cited,
          }));
        return { observations: [metadata], relations };
      },
    };
  }
  private session(
    lookup: boolean,
    value: string,
    scanLimit?: number,
  ): RawItemSession {
    let next: string | null = null;
    let items: readonly unknown[] = [];
    let index = 0;
    let delivered = 0;
    let exhausted = !lookup && !value;
    let fetched = false;
    const parametersHash = sha256(canonicalJsonBytes({ lookup, value }));
    return {
      pull_raw_item: async () => {
        if (index < items.length) {
          const raw_item = items[index++]!;
          delivered += 1;
          return {
            raw_item,
            source_exhausted_after: exhausted && index === items.length,
          };
        }
        if (exhausted) return null;
        let requestedSize = this.pageSize;
        if (!lookup && scanLimit !== undefined) {
          const remaining = scanLimit - delivered;
          if (remaining <= 0) return null;
          requestedSize = Math.min(this.pageSize, remaining);
        }
        const url = next?.startsWith("cursor:")
          ? new URL(`${this.origin.toString().replace(/\/$/u, "")}/works`)
          : next
            ? new URL(next)
            : new URL(
                `${this.origin.toString().replace(/\/$/u, "")}${lookup ? `/works/${encodeURIComponent(value)}` : "/works"}`,
              );
        if (!lookup) {
          url.searchParams.set("search", value);
          url.searchParams.set("per_page", String(requestedSize));
          url.searchParams.set(
            "cursor",
            next?.startsWith("cursor:") ? next.slice("cursor:".length) : "*",
          );
        }
        const result = page(
          await this.options.transport.request(url.toString()),
          lookup,
        );
        if (!lookup && result.items.length > this.pageSize)
          throw new Error("OpenAlex page is too large");
        if (!result.items.length) {
          if (!lookup && result.next)
            throw new Error("OpenAlex empty page has a cursor");
          exhausted = true;
          return null;
        }
        if (fetched && next === result.next)
          throw new Error("OpenAlex pagination made no progress");
        fetched = true;
        items = result.items;
        index = 0;
        next = result.next;
        exhausted = next === null;
        const raw_item = items[index++]!;
        delivered += 1;
        return {
          raw_item,
          source_exhausted_after: exhausted && index === items.length,
        };
      },
      convert_raw_item: async (raw_item) => ({
        observations: [
          observation(raw_item as Record<string, unknown>, {
            observationId: await this.observationId(),
            provenanceId: await this.provenanceId(),
            observedAt: this.clock(),
            inputSha256: await sha256(canonicalJsonBytes(raw_item)),
            parametersSha256: await parametersHash,
          }),
        ],
        relations: [],
      }),
    };
  }
}

export class OpenAlexAdapter extends JsonMetadataAdapter {
  constructor(t: MetadataTransport, b: string, d?: MetadataRecordDecoder) {
    super("openalex", t, b, d);
  }
}
