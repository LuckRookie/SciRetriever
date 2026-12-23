/**
 * BibTeX as the manuscript's own `.bib` files hold it. The library's importer
 * turns entries into metadata and forgets their text; here the text is what is
 * kept, and an entry it would reject must still be recognised by its key.
 */
export interface BibEntry {
  readonly key: string;
  /** Where the key stands in the source. */
  readonly keyAt: number;
  readonly start: number;
  readonly end: number;
  /** By lower-case name; the outer braces or quotes are gone. */
  readonly fields: ReadonlyMap<string, string>;
}

/** Past the value that starts at `at`; -1 when it does not end. Braces count as BibTeX counts them: a backslash does not hide one. */
function valueEnd(source: string, at: number, stop: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = at; i < source.length; i++) {
    const c = source[i]!;
    if (depth === 0 && !quoted && (c === "," || c === stop)) return i;
    if (c === "{") depth++;
    else if (c === "}" && --depth < 0) return -1;
    else if (c === '"' && depth === 0) quoted = !quoted;
  }
  return -1;
}

function unwrap(value: string): string {
  return value
    .split(/\s#\s/u)
    .map((part) => part.trim())
    .map((part) =>
      /^\{[^]*\}$|^"[^]*"$/u.test(part) ? part.slice(1, -1) : part,
    )
    .join("");
}

export function* bibEntries(source: string): Generator<BibEntry> {
  const opening = /@\s*([A-Za-z]+)\s*([{(])/gu;
  for (let match; (match = opening.exec(source)); ) {
    if (/^(?:comment|preamble|string)$/iu.test(match[1]!)) continue;
    const stop = match[2] === "{" ? "}" : ")";
    const keyText = /^\s*([^\s,{}()"#%'=\\]+)\s*(?=[,})])/u.exec(
      source.slice(opening.lastIndex, opening.lastIndex + 1000),
    );
    if (!keyText) continue;
    const keyAt = opening.lastIndex + keyText[0].indexOf(keyText[1]!);
    let at = opening.lastIndex + keyText[0].length;
    const fields = new Map<string, string>();
    while (source[at] === ",") {
      const name = /^,\s*(?:([^\s=,{}()"#%]+)\s*=\s*)?/u.exec(
        source.slice(at, at + 1000),
      )!;
      const from = at + name[0].length;
      at = valueEnd(source, from, stop);
      if (at < 0) break;
      if (name[1])
        fields.set(name[1].toLowerCase(), unwrap(source.slice(from, at)));
      else if (source.slice(from, at).trim()) at = -1;
      if (at < 0) break;
    }
    if (at < 0 || source[at] !== stop) continue;
    opening.lastIndex = at + 1;
    yield {
      key: keyText[1]!,
      keyAt,
      start: match.index,
      end: at + 1,
      fields,
    };
  }
}
