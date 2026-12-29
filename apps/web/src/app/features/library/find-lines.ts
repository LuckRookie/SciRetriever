import {
  ContractValidationError,
  IMPORT_LIMITS,
  extractDois,
  parseIdentifier,
  type Identifier,
  type IntakeLookupItem,
  type IntakeLookupKind,
} from "@sciretriever/contracts";

/**
 * How the 找 ball reads a line before it is handed on (page specs “文献库 →
 * ‘找’球”): the rules of the service's `lookup` adapter (technical 03
 * 6.4.12), DOI, then arXiv, then PMID, then any other address refused, then
 * a title of 10 to 500 normalized code points. The service reads the lines
 * again when they arrive; this copy only labels them as the person types,
 * and `find-lines.test.ts` holds it to the service's answers.
 */
export type FoundLine =
  | {
      readonly kind: IntakeLookupKind;
      /** The same paper named twice has the same key. */
      readonly key: string;
    }
  | {
      readonly kind: null;
      readonly reason: Exclude<
        IntakeLookupItem["reason"],
        "duplicate-line" | null
      >;
    };

const ARXIV =
  /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)((?:\d{4}\.\d{4,5}|[a-z][a-z0-9-]*(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?)/iu;
const PMID =
  /(?:(?<![a-z0-9])pmid\s*[:：]?\s*|pubmed\.ncbi\.nlm\.nih\.gov\/)(\d{1,12})(?!\d)/iu;
const DOI_TOKEN = /(?<!\d)10\.\d{4,9}\/[^\s"'<>]+/giu;
/** Typeset hyphens and private-use glyphs inside a DOI stand for “-”. */
const DOI_HYPHEN =
  /(?<=[A-Za-z0-9._;()/:<>+-])[-‐-―−](?=[A-Za-z0-9._;()/:<>+-]|$)/gu;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decoded(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
function identifier(namespace: string, value: string): Identifier | null {
  try {
    return parseIdentifier({ namespace, value });
  } catch (error) {
    if (error instanceof ContractValidationError) return null;
    throw error;
  }
}
/** A title as recognition compares it: no markup, case or punctuation. */
function normalizedTitle(value: string) {
  return value
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,15}));/giu,
      (match, hex?: string, dec?: string, name?: string) => {
        if (name !== undefined) return ENTITIES[name] ?? match;
        const point = hex !== undefined ? parseInt(hex, 16) : Number(dec);
        return point > 0 &&
          point <= 0x10ffff &&
          (point < 0xd800 || point > 0xdfff)
          ? String.fromCodePoint(point)
          : "";
      },
    )
    .normalize("NFKC")
    .replace(/<\/?[a-zA-Z][^>]*>/gu, " ")
    .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?/gu, "")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** A pasted line as the service keeps it: one space for any run of blanks. */
export const cleanLine = (raw: string) =>
  raw
    .replace(/[\p{Cc}\p{Cs}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

/** The non-empty lines of pasted text, cleaned. */
export const splitLines = (text: string) =>
  text
    .split(/\r\n|\r|\n/u)
    .map(cleanLine)
    .filter(Boolean);

/** One cleaned, non-empty line, read. */
export function readLine(text: string): FoundLine {
  const source = decoded(text).normalize("NFKC");
  const doi = extractDois(
    source.replace(DOI_TOKEN, (token) => token.replace(DOI_HYPHEN, "-")),
  )[0];
  if (doi) return { kind: "doi", key: `doi:${doi.value}` };
  const arxiv = ARXIV.exec(source),
    arxivId = arxiv ? identifier("arxiv", arxiv[1]!.toLowerCase()) : null;
  if (arxivId) return { kind: "arxiv", key: `arxiv:${arxivId.value}` };
  const pmid = PMID.exec(source),
    pmidId = pmid ? identifier("pmid", pmid[1]!) : null;
  if (pmidId) return { kind: "pmid", key: `pmid:${pmidId.value}` };
  if (/^https?:\/\//iu.test(text))
    return { kind: null, reason: "lookup-unsupported-url" };
  const title = normalizedTitle(text),
    length = [...title].length;
  if (length < 10) return { kind: null, reason: "lookup-too-short" };
  if (length > IMPORT_LIMITS.lookup_title_codepoints)
    return { kind: null, reason: "lookup-too-long" };
  return { kind: "title", key: `title:${title}` };
}

/** An identifier as a line's `key` writes it. */
export const identifierKey = ({ namespace, value }: Identifier) =>
  `${namespace}:${value}`;
/** The DOI, arXiv number or PMID a line was read as; null for the rest. */
export function lineIdentifier(found: FoundLine): Identifier | null {
  return found.kind === null || found.kind === "title"
    ? null
    : identifier(found.kind, found.key.slice(found.kind.length + 1));
}

/**
 * Why a line cannot be taken, as the page “添加文献” writes beside it: what to
 * write instead, and a few words where there is no room for more.
 */
export function lineProblem(found: Extract<FoundLine, { kind: null }>): {
  readonly full: string;
  readonly short: string;
} {
  switch (found.reason) {
    case "lookup-unsupported-url":
      return { full: "无法识别的网址，请改用 DOI", short: "请改用 DOI" };
    case "lookup-too-short":
      return { full: "过短，请写完整标题", short: "过短" };
    case "lookup-too-long":
      return { full: "过长，请只写标题", short: "过长" };
    default: {
      const unhandled: never = found.reason;
      return unhandled;
    }
  }
}

/** What the ball writes beside a line. */
export function foundLabel(found: FoundLine): string {
  switch (found.kind) {
    case "doi":
      return "DOI";
    case "arxiv":
      return "arXiv";
    case "pmid":
      return "PMID";
    case "title":
      return "标题";
    case null:
      return found.reason === "lookup-unsupported-url"
        ? "认不出这个网址"
        : found.reason === "lookup-too-short"
          ? "太短，不当作标题"
          : "太长，不当作标题";
    default: {
      const unhandled: never = found;
      return unhandled;
    }
  }
}
