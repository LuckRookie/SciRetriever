import type {
  LibraryCollectionScope,
  LiteratureId,
  LiteratureSearchItem,
  MetaLiteratureId,
} from "@sciretriever/contracts";
import {
  createBibliographyStreamEncoder,
  type BibliographyFormat,
  type BibliographySource,
} from "../literature/bibliography.js";
import {
  browseQuery,
  type LiteratureQueryService,
} from "../literature/query.js";
import {
  selectLiteratures,
  selectorQuery,
  type LiteratureSelector,
} from "./selectors.js";

export type BibliographyExportSelector = Extract<
  LiteratureSelector,
  | { readonly kind: "discovery-run" }
  | { readonly kind: "query" }
  | { readonly kind: "meta-literatures" }
  | { readonly kind: "literatures" }
>;

export type BibliographyExportLibrary = Pick<
  LiteratureQueryService,
  "search" | "targetedSnapshot"
> &
  Partial<
    Pick<LiteratureQueryService, "forEachExportPage" | "forEachSelectionPage">
  >;

export interface PreparedBibliographyExport {
  readonly format: BibliographyFormat;
  readonly collection_scope?: LibraryCollectionScope;
  readonly selected_literature_ids: readonly string[];
  readonly bytes: Uint8Array;
}

export interface StreamedBibliographyExport {
  readonly format: BibliographyFormat;
  readonly collection_scope?: LibraryCollectionScope;
  readonly exported_count: number;
  readonly byte_size: number;
  readonly selected_literature_ids?: readonly string[];
}

export class BibliographyExportError extends Error {
  readonly code = "bibliography-export" as const;
  constructor() {
    super("bibliography export failed");
    this.name = "BibliographyExportError";
  }
}

const ROLE_ORDER = new Map([
  ["published", 0],
  ["accepted-manuscript", 1],
  ["preprint", 2],
  ["other", 3],
] as const);

const EXPORT_PAGE_SIZE = 250;

function compareRepresentatives(
  left: LiteratureSearchItem,
  right: LiteratureSearchItem,
): number {
  return (
    ROLE_ORDER.get(left.literature.version_role)! -
      ROLE_ORDER.get(right.literature.version_role)! ||
    (left.literature.literature_id < right.literature.literature_id
      ? -1
      : left.literature.literature_id > right.literature.literature_id
        ? 1
        : 0)
  );
}

function representatives(
  items: readonly LiteratureSearchItem[],
): readonly LiteratureSearchItem[] {
  const groups = new Map<string, LiteratureSearchItem[]>();
  for (const item of items) {
    const metaId = item.literature.meta_literature_id;
    const group = groups.get(metaId);
    if (group) group.push(item);
    else groups.set(metaId, [item]);
  }
  return [...groups.values()].map(
    (group) => [...group].sort(compareRepresentatives)[0]!,
  );
}

function uniqueNonEmpty<T>(values: readonly T[], name: string): readonly T[] {
  if (!Array.isArray(values)) throw new TypeError(`${name} must be an array`);
  const result = [...new Set(values)];
  if (!result.length) throw new TypeError(`${name} must be non-empty`);
  return result;
}

/** Stream one consistent SQLite snapshot page-by-page without holding the whole
 * export in RAM or blocking the event loop; output bytes match the batch encoder. */
export async function streamBibliographyExport(
  library: BibliographyExportLibrary,
  selector: BibliographyExportSelector,
  format: BibliographyFormat,
  write: (chunk: Uint8Array) => Promise<void> | void,
  options: {
    readonly signal?: AbortSignal;
    readonly collectIds?: boolean;
    readonly pageSize?: number;
  } = {},
): Promise<StreamedBibliographyExport> {
  const pageSize = options.pageSize ?? EXPORT_PAGE_SIZE;
  const encoder = createBibliographyStreamEncoder(format);
  const selectedIds: string[] = [];
  let exportedCount = 0;
  let byteSize = 0;

  const emitPage = async (records: readonly BibliographySource[]) => {
    if (!records.length) return;
    const chunk = encoder.encode(records);
    exportedCount += records.length;
    if (options.collectIds) {
      for (const record of records)
        selectedIds.push(record.literature.literature_id);
    }
    if (chunk.byteLength) {
      byteSize += chunk.byteLength;
      await write(chunk);
    }
  };

  let streamed = false;
  const exportOptions = {
    pageSize,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  if (library.forEachExportPage) {
    const query = selectorQuery(selector);
    if (query !== null) {
      streamed = await library.forEachExportPage(
        { kind: "query", query },
        emitPage,
        exportOptions,
      );
    } else if (selector.kind === "literatures") {
      const ids = uniqueNonEmpty<LiteratureId>(
        selector.literature_ids,
        "literature_ids",
      );
      streamed = await library.forEachExportPage(
        { kind: "literatures", literature_ids: ids },
        emitPage,
        exportOptions,
      );
    } else if (selector.kind === "meta-literatures") {
      const ids = uniqueNonEmpty<MetaLiteratureId>(
        selector.meta_literature_ids,
        "meta_literature_ids",
      );
      streamed = await library.forEachExportPage(
        { kind: "meta-literatures", meta_literature_ids: ids },
        emitPage,
        exportOptions,
      );
    }
  }

  if (!streamed) {
    const page = await selectLiteratures(library, selector);
    const selected =
      selector.kind === "literatures"
        ? page.items
        : representatives(page.items);
    for (let offset = 0; offset < selected.length; offset += pageSize) {
      options.signal?.throwIfAborted();
      await emitPage(selected.slice(offset, offset + pageSize));
      if (offset + pageSize < selected.length)
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  if (exportedCount === 0) throw new BibliographyExportError();
  const trailer = encoder.finish();
  if (trailer.byteLength) {
    byteSize += trailer.byteLength;
    await write(trailer);
  }
  const queryForScope = selectorQuery(selector);
  const collectionScope =
    queryForScope !== null
      ? (browseQuery(queryForScope).collection_scope ?? "all")
      : undefined;
  return Object.freeze({
    format,
    exported_count: exportedCount,
    byte_size: byteSize,
    ...(collectionScope ? { collection_scope: collectionScope } : {}),
    ...(options.collectIds
      ? { selected_literature_ids: Object.freeze(selectedIds) }
      : {}),
  });
}

/** Read and encode one complete SQLite snapshot; query/meta scopes emit one representative per work. */
export async function prepareBibliographyExport(
  library: BibliographyExportLibrary,
  selector: BibliographyExportSelector,
  format: BibliographyFormat,
  signal?: AbortSignal,
): Promise<PreparedBibliographyExport> {
  const chunks: Uint8Array[] = [];
  const summary = await streamBibliographyExport(
    library,
    selector,
    format,
    (chunk) => {
      chunks.push(chunk);
    },
    { collectIds: true, ...(signal ? { signal } : {}) },
  );
  return Object.freeze({
    format,
    ...(summary.collection_scope
      ? { collection_scope: summary.collection_scope }
      : {}),
    selected_literature_ids: summary.selected_literature_ids!,
    bytes: new Uint8Array(Buffer.concat(chunks)),
  });
}
