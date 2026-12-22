import {
  parseAssetId,
  parseDocumentSelector,
  parseLiteratureId,
  type MaterialContextReference,
} from "@sciretriever/contracts";

type DocumentReference = Extract<
  MaterialContextReference,
  { kind: "document" }
>;
/** A stretch of one fixed text, as the address keeps it. */
export type FixedSource = Omit<DocumentReference, "asset_sha256"> & {
  /**
   * Null from a search hit, which does not carry it: the document version and
   * its representation's hash already fix the text.
   */
  readonly asset_sha256: DocumentReference["asset_sha256"] | null;
};

export function sourceParameters(source: FixedSource): Record<string, string> {
  return {
    source: source.kind,
    document: source.document_version_id,
    asset: source.asset_id,
    ...(source.asset_sha256 ? { assetHash: source.asset_sha256 } : {}),
    representation: source.representation_sha256,
    start: String(source.start_utf8),
    end: String(source.end_utf8),
  };
}

/** The address's fixed text; null for a paper opened as it is now. */
export function readFixedSource(
  parameters: URLSearchParams,
): FixedSource | null {
  if (parameters.get("source") !== "document") return null;
  const get = (key: string) => {
    const value = parameters.get(key);
    if (!value || parameters.getAll(key).length !== 1)
      throw new Error("固定来源引用不完整");
    return value;
  };
  const hash = (key: string) => {
    const value = get(key);
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("固定来源 hash 无效");
    return value;
  };
  const integer = (key: string) => {
    const raw = get(key),
      value = Number(raw);
    if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value))
      throw new Error("固定来源范围无效");
    return value;
  };
  const range = parseDocumentSelector({
    kind: "range",
    start_utf8: integer("start"),
    end_utf8: integer("end"),
  });
  if (range.kind !== "range") throw new Error("固定来源范围无效");
  return {
    kind: "document",
    literature_id: parseLiteratureId(get("literature")),
    document_version_id: parseAssetId(get("document")),
    representation_sha256: hash("representation"),
    asset_id: parseAssetId(get("asset")),
    asset_sha256: parameters.has("assetHash") ? hash("assetHash") : null,
    start_utf8: range.start_utf8,
    end_utf8: range.end_utf8,
  };
}
