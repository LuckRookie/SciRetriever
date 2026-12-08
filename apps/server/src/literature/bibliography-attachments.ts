import {
  ContractValidationError,
  EMPTY_METADATA,
  importString,
  inferAttachmentMediaType,
  parseImportData,
  type ImportExcluded,
  type ImportFile,
} from "@sciretriever/contracts";

/** Keep escapes until both the attachment and field separators are identified. */
function splitEscaped(value: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\") i++;
    else if (value[i] === separator) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}
const unescape = (value: string) => value.replace(/\\([\\:;{}])/gu, "$1");

function bibAttachment(value: string) {
  const parts = splitEscaped(value, ":"),
    last = unescape(parts.at(-1)!).trim();
  if (
    parts.length < 2 ||
    !/^(?:[a-z][a-z0-9+-]*|[a-z][a-z0-9.+-]*\/[a-z0-9.+-]+)?$/iu.test(last)
  )
    return { path: unescape(value), type: "" };
  parts.pop();
  // A drive or URI at the start belongs to the path, not an attachment label.
  if (
    parts.length > 1 &&
    !/^(?:[a-z]|file|internal-pdf)$/iu.test(unescape(parts[0]!).trim())
  )
    parts.shift();
  return { path: unescape(parts.join(":")), type: last.toLowerCase() };
}

function fileReference(
  path: string,
  position: string,
  internalPdfIds = false,
  declaredType = "",
  preferred = true,
): ImportFile | null {
  try {
    path = importString(path);
    const resolveMediaType = (name: string) =>
      declaredType === "pdf" ||
      declaredType === "application/pdf" ||
      /\.pdf$/iu.test(name)
        ? "application/pdf"
        : inferAttachmentMediaType(declaredType || null, name);
    // EndNote's `internal-pdf://<folder>/<name>` (6.4.14): the folder is the
    // attachment's ID, compared as “ID/file name” with delivered paths.
    const internal = internalPdfIds
      ? /^internal-pdf:\/\/([^/\\?#:]+)\/([^/\\?#]+)$/iu.exec(path)
      : null;
    if (internal) {
      let folder: string, name: string;
      try {
        folder = decodeURIComponent(internal[1]!);
        name = decodeURIComponent(internal[2]!);
      } catch (error) {
        if (error instanceof URIError) return null;
        throw error;
      }
      if (
        [folder, name].some((v) => v === "." || v === ".." || /[/\\:]/u.test(v))
      )
        return null;
      return parseImportData({
        records: [
          {
            external_id: "attachment",
            metadata: EMPTY_METADATA,
            files: [
              {
                external_id: folder,
                file_name: name,
                media_type: resolveMediaType(name),
                preferred,
              },
            ],
          },
        ],
      }).records[0]!.files[0]!;
    }
    const uri = /^(?:file|internal-pdf):\/\//iu.exec(path);
    let local = uri !== null;
    if (uri) {
      if (/[?#]/u.test(path)) return null;
      try {
        path = decodeURIComponent(path.slice(uri[0].length));
      } catch (error) {
        if (error instanceof URIError) return null;
        throw error;
      }
      if (/[?#]/u.test(path)) return null;
    } else if (/^[a-z][a-z0-9+.-]*:/iu.test(path) && !/^[a-z]:/iu.test(path))
      return null;
    path = importString(path).replaceAll("\\", "/");
    const parts = path.split("/");
    if (parts.some((part) => part === "." || part === "..")) return null;
    local ||= /^(?:\/|[a-z]:|~[^/]*\/)/iu.test(path);
    const file_name = parts.at(-1)!;
    const external_id = local ? `local-file:${position}:${file_name}` : path;
    // Use the same contract as neutral records; a bad attachment never rejects
    // the bibliography record that contains it.
    return parseImportData({
      records: [
        {
          external_id: "attachment",
          metadata: EMPTY_METADATA,
          files: [
            {
              external_id,
              file_name,
              media_type: resolveMediaType(file_name),
              preferred,
            },
          ],
        },
      ],
    }).records[0]!.files[0]!;
  } catch (error) {
    if (error instanceof ContractValidationError) return null;
    throw error;
  }
}

/**
 * Pure conversion (6.1, 6.4.14). L1 / EndNote tags are whole paths; BibTeX file
 * uses escaped : / ; fields. The first valid PDF is preferred (primary PDF
 * candidate); every other valid PDF or non-PDF reference is emitted with
 * `preferred: false` as an attachment reference.
 */
export function bibliographyAttachments(
  fields: readonly string[],
  bibtex: boolean,
  sequence: number,
  recordIndex: number,
  /** EndNote exports: `internal-pdf://<folder>/<name>` pairs by folder ID. */
  internalPdfIds = false,
): { files: readonly ImportFile[]; excluded: readonly ImportExcluded[] } {
  const files: ImportFile[] = [],
    counts = new Map<string, number>();
  const exclude = (kind: string) =>
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  let index = 0;
  let hasPreferredPdf = false;
  for (const field of fields)
    for (const value of bibtex ? splitEscaped(field, ";") : [field]) {
      if (!value.trim()) continue;
      const attachment = bibtex
        ? bibAttachment(value.trim())
        : { path: value, type: "" };
      const parsed = fileReference(
        attachment.path,
        `${sequence}:${recordIndex}:${index++}`,
        internalPdfIds,
        attachment.type,
        false,
      );
      if (!parsed) {
        exclude("invalid-file-reference");
        continue;
      }
      const isPreferred =
        !hasPreferredPdf && parsed.media_type === "application/pdf";
      if (isPreferred) hasPreferredPdf = true;
      files.push(isPreferred ? { ...parsed, preferred: true } : parsed);
    }
  return {
    files,
    excluded: [...counts].map(([kind, count]) => ({ kind, count })),
  };
}
