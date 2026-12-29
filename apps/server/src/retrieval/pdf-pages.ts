import { createHash } from "node:crypto";
import type { SearchEvidencePdfPassage } from "@sciretriever/contracts";
import { needlesOf, weighWords } from "../literature/phrase-match.js";
import type { QueryWord } from "../literature/query-words.js";
import { ftsIndexText } from "../literature/unicode-casefold.js";
import {
  joinUnits,
  pdfPageText,
  textOf,
  type TextUnit,
} from "../proofread/pdf-page-text.js";
import type { PdfTextReader } from "../proofread/pdf-text.js";
import type { PageMatch } from "../storage/sqlite/search-evidence.js";
import { divideReferences } from "./pdf-references.js";
import { readableExcerpt, Recent } from "./unified-search-passages.js";

/** Pages kept, as many as five long answers quote. */
const RECENT_PAGES = 250;

type PageText = ReturnType<typeof pdfPageText>;
const pageKey = ({ asset_id, page }: PageMatch) => `${asset_id}\0${page}`;

/** A passage of a page, and the SHA-256 of its text. */
interface QuotedPage {
  readonly passage: SearchEvidencePdfPassage;
  readonly sha256: string;
}

/**
 * Quotes the pages search found. The index keeps their words alone, so a page
 * is read again from its PDF, as `read` does, and divided into the same
 * passages: the place of one opens there.
 */
export class PdfPageReader {
  private readonly recent = new Recent<PageText>(RECENT_PAGES);
  constructor(private readonly pdfs: Pick<PdfTextReader, "read">) {}

  /** Begins to read the pages of all these, opening each PDF once. */
  load(matches: readonly PageMatch[]): void {
    const wanted = new Map<string, PageMatch[]>();
    for (const match of matches)
      if (!this.recent.has(pageKey(match)))
        wanted.set(match.asset_id, [
          ...(wanted.get(match.asset_id) ?? []),
          match,
        ]);
    for (const of of wanted.values()) {
      const read = this.read(of[0]!, [...new Set(of.map((m) => m.page))]);
      for (const match of of) void this.page(match, read);
    }
  }

  private page(
    match: PageMatch,
    read?: ReturnType<PdfPageReader["read"]>,
  ): Promise<PageText> {
    return this.recent.get(pageKey(match), async () => {
      const page = (await (read ?? this.read(match, [match.page]))).get(
        match.page,
      );
      if (!page) throw new Error("page missing");
      return page;
    });
  }

  /** Not cancelled with a request: another one may be waiting for the pages. */
  private async read(
    { asset_id, asset_sha256: sha256 }: PageMatch,
    pages: readonly number[],
  ): Promise<ReadonlyMap<number, PageText>> {
    const found = new Map<number, PageText>();
    let only = [...pages].sort((a, b) => a - b);
    // Of many full pages one call reads only the first.
    while (only.length) {
      const answer = await this.pdfs.read(
        { asset_id, sha256 },
        { from: only[0]!, to: only.at(-1)!, only },
      );
      for (const page of answer.pages) found.set(page.page, pdfPageText(page));
      const last = answer.pages.at(-1)?.page ?? Infinity;
      only = only.filter((page) => page > last);
    }
    return found;
  }

  async quote(
    match: PageMatch,
    words: readonly QueryWord[],
  ): Promise<QuotedPage> {
    const { asset_id, asset_sha256, page, references } = match;
    const { source, units } = await this.page(match);
    const needles = needlesOf(words);
    const [best] = this.within(match, source, joinUnits(source, units))
      .map((unit) => {
        const text = textOf(source, unit);
        return { unit, text, ...weighWords(ftsIndexText(text), needles) };
      })
      // The sort is stable: of equals, the first on the page.
      .sort((a, b) => b.held - a.held || b.relevance - a.relevance);
    if (!best) throw new Error("page changed");
    const { start, end } = best.unit;
    return {
      passage: {
        ...readableExcerpt(best.text, words),
        ...{ document_version_id: null, section_title: null },
        ...{ asset_id, asset_sha256, page },
        ...{ unit_start_utf8: start, unit_end_utf8: end },
        ...(references ? { in_references: true as const } : {}),
        ...(match.supplementary ? { supplementary: true as const } : {}),
      },
      sha256: createHash("sha256")
        .update(source.subarray(start, end))
        .digest("hex"),
    };
  }

  /** The passages in the part of the page that matched. */
  private within(
    { inside, references }: PageMatch,
    source: Uint8Array,
    units: readonly TextUnit[],
  ): readonly TextUnit[] {
    const text = Buffer.from(source).toString("utf8");
    let at = 0;
    const parts = divideReferences(text, inside).stretches.map((stretch) => ({
      references: stretch.references,
      start: at,
      end: (at += Buffer.byteLength(text.slice(stretch.start, stretch.end))),
    }));
    return units.filter((unit) =>
      parts.some(
        (part) =>
          part.references === references &&
          part.start < unit.end &&
          unit.start < part.end,
      ),
    );
  }
}
