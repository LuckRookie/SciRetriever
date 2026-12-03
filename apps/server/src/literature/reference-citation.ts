import {
  EMPTY_METADATA,
  parseLiteratureMetadata,
  type Author,
  type Identifier,
  type LiteratureMetadata,
} from "@sciretriever/contracts";

const YEAR_PAREN_RE = /\(((?:18|19|20)\d{2})[a-z]?\)/u;
const YEAR_STANDALONE_RE = /\b((?:18|19|20)\d{2})\b/u;
const LEADING_INDEX_RE = /^(?:\[\d{1,5}\]|\(\d{1,5}\)|\d{1,5}[.)])\s*/u;
const TRAILING_DOI_URL_RE =
  /(?:(?:\s*[.,;]\s*|\s+)(?:(?:doi\s*[:：]?\s*|https?:\/\/(?:dx\.)?doi\.org\/)10\.\d{4,9}\/\S+|10\.\d{4,9}\/\S+|https?:\/\/\S+))+$/iu;
const QUOTED_TITLE_RE = /[“"]([^“”"]{5,400})[”"]/u;
const VOLUME_TAIL_RE =
  /(?:,\s*(?:vol(?:ume)?\.?|no\.?|issue|pp?\.?)\s*\d.*|[,;]\s*\d+\s*(?:\([^)]+\))?\s*(?:[:：,]\s*\d[\d–—-]*)?.*|\s+\d+\s*(?:\([^)]+\))?\s*[:：]\s*\d[\d–—-]*.*|\s*\(?(?:18|19|20)\d{2}\)?\s*[;:,].*)$/iu;

function cleanText(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function stripOuterPunctuation(value: string): string {
  return cleanText(value).replace(/^[,.;:：\-–—\s]+|[,.;:：\-–—\s]+$/gu, "");
}

function parseAuthors(segment: string): Author[] {
  let cleaned = stripOuterPunctuation(segment)
    .replace(/\b(?:et\s+al\.?|and\s+others)\b\.?$/iu, "")
    .trim();
  cleaned = stripOuterPunctuation(cleaned);
  if (!cleaned) return [];

  let names: string[];
  if (cleaned.includes(";")) {
    names = cleaned.split(/\s*;\s*/u);
  } else {
    // Detect "Family, G., & Family2, G." vs "G. Family, G. Family2"
    const normalized = cleaned.replace(/\s*(?:,\s*)?(?:&|\band\b)\s+/giu, ", ");
    const parts = normalized
      .split(/\s*,\s*/u)
      .map((part) => part.trim())
      .filter(Boolean);
    const looksLikeInitial = (value: string) =>
      /^(?:[A-Z]\.?(?:[\s-]*[A-Z]\.?){0,3}|[A-Z][a-z]+(?:\s+[A-Z]\.?)+)$/u.test(
        value,
      ) && !/\s+[A-Z][a-z]{2,}$/u.test(value);
    if (
      parts.length >= 2 &&
      parts.length % 2 === 0 &&
      parts.every((part, index) => index % 2 === 0 || looksLikeInitial(part))
    ) {
      names = [];
      for (let i = 0; i < parts.length; i += 2) {
        names.push(`${parts[i]!}, ${parts[i + 1]!}`);
      }
    } else {
      names = parts;
    }
  }

  const authors: Author[] = [];
  for (const raw of names) {
    const display = stripOuterPunctuation(raw);
    if (!display || display.length > 200 || /^\d+$/u.test(display)) continue;
    let given_name: string | null = null;
    let family_name: string | null = null;
    if (display.includes(",")) {
      const [family, given] = display.split(",", 2).map((s) => s.trim());
      if (family) family_name = family;
      if (given) given_name = given;
    } else {
      const tokens = display.split(/\s+/u).filter(Boolean);
      if (tokens.length >= 2) {
        family_name = tokens[tokens.length - 1] ?? null;
        given_name = tokens.slice(0, -1).join(" ") || null;
      }
    }
    authors.push({
      kind: "person",
      display_name: display,
      given_name,
      family_name,
      orcid: null,
      affiliations: [],
    });
    if (authors.length >= 50) break;
  }
  return authors;
}

function cleanVenue(raw: string): string | null {
  let value = stripOuterPunctuation(raw);
  if (!value) return null;
  value = value.replace(VOLUME_TAIL_RE, "");
  value = value.replace(/\b(?:18|19|20)\d{2}\b.*$/u, "");
  value = stripOuterPunctuation(value);
  if (!value || value.length < 2 || /^\d+$/u.test(value)) return null;
  return value.slice(0, 500);
}

/**
 * Split a citation on sentence boundaries (`. `, `? `, `! `) without breaking
 * author initials (`J. Smith`, `A. B.`) or `et al.`.
 */
function splitSentences(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch !== "." && ch !== "?" && ch !== "!") continue;
    const next = text[i + 1];
    if (next !== undefined && !/\s/u.test(next)) continue;
    const before = text.slice(start, i);
    if (ch === ".") {
      if (
        /(?:^|[\s,(-])(?:[A-Z]|et\s+al|vol|no|pp|eds?|proc|trans|int|j|rev|conf|ann)$/iu.test(
          before,
        )
      ) {
        continue;
      }
    }
    const piece = cleanText(text.slice(start, i + (ch === "." ? 0 : 1)));
    if (piece) parts.push(piece);
    start = i + 1;
  }
  const tail = cleanText(text.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

function looksLikeAuthors(value: string): boolean {
  if (value.length > 260) return false;
  return (
    /\bet\s+al\.?/iu.test(value) ||
    /(?:^|[\s,])(?:[A-Z]\.){1,3}/u.test(value) ||
    /,/u.test(value) ||
    /\s(?:and|&)\s/iu.test(value)
  );
}

/**
 * Best-effort offline parser extracting title, authors, publication year,
 * venue and canonical DOI from a parsed reference line when external metadata
 * sources return nothing (spec 6.4.15).
 */
export function parseReferenceCitationMetadata(
  rawText: string,
  doi: Identifier,
): LiteratureMetadata {
  const normalized = cleanText(rawText).replace(LEADING_INDEX_RE, "").trim();
  const body = stripOuterPunctuation(
    normalized.replace(TRAILING_DOI_URL_RE, ""),
  );

  let publication_year: number | null = null;
  let authors: Author[] = [];
  let title: string | null = null;
  let venue: string | null = null;

  const parenYear = YEAR_PAREN_RE.exec(body);
  const quoted = QUOTED_TITLE_RE.exec(body);

  if (parenYear) {
    publication_year = Number(parenYear[1]);
    const beforeYear = stripOuterPunctuation(body.slice(0, parenYear.index));
    const afterYear = stripOuterPunctuation(
      body.slice(parenYear.index + parenYear[0].length),
    );
    if (beforeYear) authors = parseAuthors(beforeYear);
    if (afterYear) {
      const quotedAfter = QUOTED_TITLE_RE.exec(afterYear);
      if (quotedAfter) {
        title = stripOuterPunctuation(quotedAfter[1]!);
        venue = cleanVenue(
          afterYear.slice(quotedAfter.index + quotedAfter[0].length),
        );
      } else {
        const sentences = splitSentences(afterYear);
        if (sentences.length >= 2) {
          title = stripOuterPunctuation(sentences[0]!);
          venue = cleanVenue(sentences.slice(1).join(". "));
        } else if (sentences.length === 1) {
          title = stripOuterPunctuation(sentences[0]!);
        }
      }
    }
  } else if (quoted) {
    const beforeQuote = stripOuterPunctuation(body.slice(0, quoted.index));
    const afterQuote = stripOuterPunctuation(
      body.slice(quoted.index + quoted[0].length),
    );
    if (beforeQuote) authors = parseAuthors(beforeQuote);
    title = stripOuterPunctuation(quoted[1]!);
    const yearMatch = YEAR_STANDALONE_RE.exec(afterQuote);
    if (yearMatch) publication_year = Number(yearMatch[1]);
    venue = cleanVenue(afterQuote);
  } else {
    const yearMatch = YEAR_STANDALONE_RE.exec(body);
    if (yearMatch) publication_year = Number(yearMatch[1]);
    const sentences = splitSentences(body);
    if (sentences.length >= 3) {
      authors = parseAuthors(sentences[0]!);
      title = stripOuterPunctuation(sentences[1]!);
      venue = cleanVenue(sentences.slice(2).join(". "));
    } else if (sentences.length === 2) {
      if (looksLikeAuthors(sentences[0]!)) {
        authors = parseAuthors(sentences[0]!);
        title = stripOuterPunctuation(sentences[1]!);
      } else {
        title = stripOuterPunctuation(sentences[0]!);
        venue = cleanVenue(sentences[1]!);
      }
    } else if (body) {
      title = body;
    }
  }

  if (title && title.length > 500) title = title.slice(0, 500).trim();
  if (!title && body) title = body.slice(0, 500).trim() || null;

  try {
    return parseLiteratureMetadata({
      ...EMPTY_METADATA,
      title,
      authors,
      publication_year,
      venue,
      identifiers: [doi],
    });
  } catch {
    return parseLiteratureMetadata({
      ...EMPTY_METADATA,
      title: body ? body.slice(0, 500).trim() || null : null,
      publication_year,
      identifiers: [doi],
    });
  }
}
