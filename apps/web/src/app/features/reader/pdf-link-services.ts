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
} from "../../../reading/contract.js";
import { readDocument } from "../../../reading/transport.js";
import type { ApiClient } from "../../data/api.js";
import { archiveQuery } from "../../data/archive.js";
import { submitLookup } from "../../data/intake-lookup.js";
import {
  collectLiteratures,
  emptyQuery,
  searchLibrary,
} from "../../data/library.js";
import { record } from "../../data/wire.js";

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
  readonly open: (literatureId: string) => void;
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
  let references: Promise<readonly StructureReference[]> | null = null;
  const allReferences = () =>
    (references ??= (async () => {
      if (!document) return [];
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
          return [];
        if (annotation && annotation !== r.annotation_id) return [];
        annotation = r.annotation_id;
        text += r.text;
        if (text.length > 16 * 1024 * 1024) return [];
        continuation =
          typeof r.continuation === "string" ? r.continuation : null;
      } while (continuation);
      return parseStructureAnnotation(JSON.parse(text)).references;
    })().catch(() => {
      references = null;
      return [];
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
    async reference(segmentId) {
      const entry = (await allReferences()).find((r) =>
        r.segment_ids.includes(segmentId),
      );
      return entry ? { doi: entry.doi } : null;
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
        // Only the bibliography: no PDF is fetched (spec 3.5).
        add: async () => {
          if (id) {
            await collectLiteratures(api, [id]);
            return "collected";
          }
          await submitLookup(api, doi);
          return "submitted";
        },
      };
    },
  };
}
