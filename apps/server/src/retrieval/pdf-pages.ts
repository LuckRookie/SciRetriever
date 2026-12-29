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
  private readonly recent = new Recent<ReturnType<typeof pdfPageText>>(
    RECENT_PAGES,
  );
  constructor(private readonly pdfs: Pick<PdfTextReader, "read">) {}

  /** Not cancelled with a request: another one may be waiting for the page. */
  private page(asset_id: string, sha256: string, page: number) {
    return this.recent.get(`${asset_id}\0${page}`, async () => {
      const { pages } = await this.pdfs.read(
        { asset_id, sha256 },
        { from: page, to: page },
      );
      if (!pages[0]) throw new Error("page missing");
      return pdfPageText(pages[0]);
    });
  }

  async quote(
    match: PageMatch,
    words: readonly QueryWord[],
  ): Promise<QuotedPage> {
    const { asset_id, asset_sha256, page, references } = match;
    const { source, units } = await this.page(asset_id, asset_sha256, page);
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
