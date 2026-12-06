import {
  parseStructureAnnotation,
  type DocumentReadingRef,
  type DocumentReadResultMap,
  type StructureAnnotation,
} from "@sciretriever/contracts";
import type {
  LibraryPaper,
  PageBox,
  PdfLinkServices,
  PdfStructure,
  ReadingContext,
  ReferenceEntry,
  StructureFigure,
} from "../../../reading/contract.js";
import { entryNumber } from "../../../reading/pdf-targets.js";
import { readDocument } from "../../../reading/transport.js";
import { keptRead } from "../../../reading/session-cache.js";
import { ApiError, type ApiClient } from "../../data/api.js";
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
    ? "此参考文献无 DOI，无法加入文献库。"
    : code === "reference-not-found"
      ? "本文献的参考文献已更新，请刷新后重试。"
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
  /** After a jump in the PDF: the prompt with its way back. */
  readonly jumped: (page: number) => void;
}): PdfLinkServices {
  const { api, ctx, document } = options;
  // Each read is kept once it succeeds; a failed one is read again on the
  // next use, after a pause, never kept as “nothing there”.
  /**
   * The version's structure annotation as its segments name it: a page
   * carries `annotation_id` only when the version has one (never a draft),
   * so a paper without one is not asked for it.
   */
  let annotated: string | null = null;
  const allSegments = keptRead(async (): Promise<readonly Segment[]> => {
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
      if (cursor === null) annotated = page.annotation_id ?? null;
      out.push(...page.segments);
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  });
  /** “No annotation” and “not a usable one” are answers; anything else is a failure. */
  const noAnnotation = (error: unknown) =>
    error instanceof ApiError &&
    error.kind === "business" &&
    /annotation-(?:missing|invalid)/u.test(`${error.code} ${error.message}`);
  /**
   * The structure annotation: null when the paper has none (or one that
   * cannot be used), an answer kept like any other; a failure to reach it
   * rejects and is read again later.
   */
  const readAnnotation = keptRead(
    async (): Promise<StructureAnnotation | null> => {
      if (!document) return null;
      let continuation: string | null = null,
        // The one the segments named, so the two agree.
        annotation: string | null = annotated,
        text = "";
      do {
        const reply: unknown = await archiveQuery(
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
        ).catch((error: unknown) => {
          if (noAnnotation(error)) return null;
          throw error;
        });
        if (reply === null) return null;
        const r = record(reply, "annotation");
        if (typeof r.text !== "string" || typeof r.annotation_id !== "string")
          return null;
        if (annotation && annotation !== r.annotation_id) return null;
        annotation = r.annotation_id;
        text += r.text;
        if (text.length > 16 * 1024 * 1024) return null;
        continuation =
          typeof r.continuation === "string" ? r.continuation : null;
      } while (continuation);
      try {
        return parseStructureAnnotation(JSON.parse(text));
      } catch {
        return null;
      }
    },
  );
  /** The figures and the reference list with their places (spec 3.5 “认出目标”). */
  let structureNow: PdfStructure | null = null,
    byteEntries: { start: number; end: number; entry: ReferenceEntry }[] = [];
  const structure = keptRead(async (): Promise<PdfStructure | null> => {
    const list = await allSegments();
    // No annotation (a draft, or not arranged yet): nothing to ask for.
    if (annotated === null) return null;
    const annotation = await readAnnotation();
    if (!annotation) return null;
    const byId = new Map(list.map((s) => [s.segment_id, s]));
    const places = (ids: readonly string[]) =>
      ids.flatMap((id) => {
        const s = byId.get(id);
        if (!s) return [];
        return [
          ...(s.region && s.page ? [{ page: s.page, region: s.region }] : []),
          ...(s.continuation_regions ?? []),
        ];
      });
    // A figure's panels share its caption: one figure, its objects together.
    const groups = new Map<string, StructureFigure & { objects: PageBox[] }>();
    for (const f of annotation.figures) {
      const captionIds =
        "caption_segment_ids" in f
          ? f.caption_segment_ids
          : f.caption_segment_id
            ? [f.caption_segment_id]
            : [];
      const key = captionIds.length
        ? `${f.kind}:${captionIds.join(",")}`
        : `${f.kind}:${f.object_segment_id}`;
      const object = byId.get(f.object_segment_id);
      const group = groups.get(key) ?? {
        kind: f.kind,
        page: object?.page ?? f.page + 1,
        objects: [],
        captions: places(captionIds).map((c) => c.region),
        captioned: captionIds.length > 0,
      };
      if (object?.region && object.page === group.page)
        group.objects.push(object.region);
      groups.set(key, group);
    }
    const references: ReferenceEntry[] = annotation.references.map((r) => ({
      referenceId: `${annotation.annotation_id}:${r.reference_index}`,
      doi: r.doi,
      text: r.text,
      index: r.reference_index,
      number: entryNumber(r.text),
      places: places(r.segment_ids),
      segmentIds: r.segment_ids,
    }));
    const referencePages = new Set<number>();
    for (const r of annotation.references)
      for (const id of r.segment_ids) {
        const page = byId.get(id)?.page;
        if (page) referencePages.add(page);
      }
    byteEntries = references.flatMap((entry) =>
      entry.segmentIds.flatMap((id) => {
        const s = byId.get(id);
        return s ? [{ start: s.start_utf8, end: s.end_utf8, entry }] : [];
      }),
    );
    structureNow = {
      figures: [...groups.values()],
      references,
      referencePages,
    };
    return structureNow;
  });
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
      const read = await structure();
      return (
        read?.references.find((r) => r.segmentIds.includes(segmentId)) ?? null
      );
    },
    structure,
    structureNow() {
      if (!structureNow) void structure().catch(() => undefined);
      return structureNow;
    },
    entryAtByte(start) {
      if (!structureNow) void structure().catch(() => undefined);
      return (
        byteEntries.find((e) => start >= e.start && start < e.end)?.entry ??
        null
      );
    },
    jumped: (page) => options.jumped(page),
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
              // A DOI read from the entry's link, which the parse lacks.
              ...(entry.doiFromLink && entry.doi ? { doi: entry.doi } : {}),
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
          throw new Error("加入文献库返回的数据无效，请刷新后重试");
      } catch (error) {
        options.notify(`加入文献库失败：${refusal(error)}`);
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
