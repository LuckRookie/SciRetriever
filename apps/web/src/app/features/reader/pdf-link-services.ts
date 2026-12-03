import {
  parseStructureAnnotation,
  type DocumentReadingRef,
  type DocumentReadResultMap,
  type StructureReference,
} from "@sciretriever/contracts";
import type {
  LibraryPaper,
  PageBox,
  PdfLinkServices,
  ReadingContext,
  ReferenceEntry,
} from "../../../reading/contract.js";
import { readDocument } from "../../../reading/transport.js";
import type { ApiClient } from "../../data/api.js";
import { archiveQuery } from "../../data/archive.js";
import { emptyQuery, searchLibrary } from "../../data/library.js";
import { record } from "../../data/wire.js";
import { errorMessage } from "../../strings.js";

/** What adding a reference did (materials 6.4.15). */
export interface ReferenceAdded {
  readonly outcome: "collected" | "added";
  readonly literatureId: string;
  /** The batch it formed, for `added`. */
  readonly batchId: string | null;
  readonly title: string | null;
}
const OUTCOMES = ["in-library", "collected", "added"] as const;
/** The service's refusals in the reader's words; else the general message. */
const refusal = (error: unknown) => {
  const code = error instanceof Error ? error.message : "";
  return code === "reference-without-doi"
    ? "这条参考文献没有 DOI，不能直接加入文献库。"
    : code === "reference-not-found"
      ? "这篇的参考文献已经变了，请刷新后再试。"
      : errorMessage(error);
};

type Segment = Awaited<
  ReturnType<typeof readDocument<"segments">>
>["segments"][number];
const inside = (box: PageBox, x: number, y: number) =>
  x >= box[0] - 2 && x <= box[2] + 2 && y >= box[1] - 2 && y <= box[3] + 2;
const area = (box: PageBox) => (box[2] - box[0]) * (box[3] - box[1]);

/**
 * The library's side of the PDF's links (reading-experience 3.5 “链接”),
 * from reads the page already has: the version's segments and their places
 * (the leaf block at a link's target), the references step's reading of
 * the reference list (the entry a segment is, with its DOI), and the
 * library searched by DOI. Each read is made once, when first needed.
 */
export function pdfLinkServices(options: {
  readonly api: ApiClient;
  readonly ctx: ReadingContext;
  readonly document: DocumentReadingRef | null;
  /** The paper being read. */
  readonly literatureId: string;
  readonly open: (literatureId: string) => void;
  /** The prompt after a reference was added, with its actions (spec 3.5). */
  readonly added: (added: ReferenceAdded, undone: () => void) => void;
  readonly notify: (message: string) => void;
  /** Opens 找文献 → 指定文献 filled with these words. */
  readonly lookUp: (text: string) => void;
}): PdfLinkServices {
  const { api, ctx, document } = options;
  let segments: Promise<readonly Segment[]> | null = null;
  const allSegments = () =>
    (segments ??= (async () => {
      if (!document) return [];
      const out: Segment[] = [];
      let cursor: string | null = null;
      do {
        const page: DocumentReadResultMap["segments"] = await readDocument(
          ctx,
          "segments",
          {
            document_version_id: document.document_version_id,
            section_id: null,
            limit: 200,
            cursor,
          },
        );
        out.push(...page.segments);
        cursor = page.next_cursor;
      } while (cursor);
      return out;
    })().catch(() => {
      segments = null;
      return [];
    }));
  let references: Promise<{
    readonly annotationId: string;
    readonly list: readonly StructureReference[];
  } | null> | null = null;
  const allReferences = () =>
    (references ??= (async () => {
      if (!document) return null;
      let continuation: string | null = null,
        annotation: string | null = null,
        text = "";
      do {
        const r = record(
          await archiveQuery(
            api,
            "document-annotation",
            {
              document_version_id: document.document_version_id,
              annotation_id: annotation,
              field: "all",
              max_bytes: 65536,
              continuation,
            },
            ctx.signal,
          ),
          "annotation",
        );
        if (typeof r.text !== "string" || typeof r.annotation_id !== "string")
          return null;
        if (annotation && annotation !== r.annotation_id) return null;
        annotation = r.annotation_id;
        text += r.text;
        if (text.length > 16 * 1024 * 1024) return null;
        continuation =
          typeof r.continuation === "string" ? r.continuation : null;
      } while (continuation);
      const parsed = parseStructureAnnotation(JSON.parse(text));
      return { annotationId: parsed.annotation_id, list: parsed.references };
    })().catch(() => {
      references = null;
      return null;
    }));
  return {
    async blockAt(page, x, y) {
      // The smallest leaf block holding the point, on its page or the part
      // of it that runs on there.
      let best: { region: PageBox; segmentId: string } | null = null;
      for (const s of await allSegments()) {
        const boxes: PageBox[] = [
          ...(s.page === page && s.region ? [s.region] : []),
          ...(s.continuation_regions ?? [])
            .filter((c) => c.page === page)
            .map((c) => c.region),
        ];
        for (const box of boxes)
          if (inside(box, x, y) && (!best || area(box) < area(best.region)))
            best = { region: box, segmentId: s.segment_id };
      }
      return best;
    },
    async reference(segmentId): Promise<ReferenceEntry | null> {
      const read = await allReferences();
      const entry = read?.list.find((r) => r.segment_ids.includes(segmentId));
      return read && entry
        ? {
            referenceId: `${read.annotationId}:${entry.reference_index}`,
            doi: entry.doi,
            text: entry.text,
          }
        : null;
    },
    async paper(doi) {
      const found = await searchLibrary(
        api,
        {
          ...emptyQuery(),
          collection_scope: "all",
          identifiers: [{ namespace: "doi", value: doi }],
        },
        "title-asc",
        null,
        ctx.signal,
        1,
      );
      const item = found.items[0];
      const id = item?.literature.literature_id;
      const state: LibraryPaper["state"] = !item
        ? "absent"
        : item.collected === false
          ? "candidate"
          : "collected";
      return {
        state,
        open: id && state === "collected" ? () => options.open(id) : null,
      };
    },
    async add(entry, undone) {
      let r: Record<string, unknown>;
      try {
        r = record(
          (
            await api.request("/api/library/add-from-reference", {
              literature_id: options.literatureId,
              reference_id: entry.referenceId,
            })
          ).result,
          "add result",
        );
        if (
          !(OUTCOMES as readonly unknown[]).includes(r.outcome) ||
          typeof r.literature_id !== "string" ||
          !(r.batch_id === null || typeof r.batch_id === "string") ||
          !(r.title === null || typeof r.title === "string")
        )
          throw new Error("加入文献库的回执无效");
      } catch (error) {
        options.notify(`没有加入文献库：${refusal(error)}`);
        throw error;
      }
      const id = r.literature_id;
      // Already in the library: the line opens it, no prompt (spec 3.5).
      if (r.outcome !== "in-library")
        options.added(
          {
            outcome: r.outcome as ReferenceAdded["outcome"],
            literatureId: id,
            batchId: r.batch_id as string | null,
            title: r.title as string | null,
          },
          undone,
        );
      return () => options.open(id);
    },
    check(entry) {
      // The entry's first line without its number (“[1]”, “1.”): its words
      // as printed, for 指定文献 to find.
      const line =
        entry.text
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .find(Boolean) ?? "";
      options.lookUp(line.replace(/^(?:\[\d+\]|\d+\.)\s*/u, "").slice(0, 500));
    },
  };
}
