import type {
  LiteratureDetail,
  LiteratureSearchItem,
} from "@sciretriever/contracts";

/**
 * “复制诊断信息” for one paper (design core rule 8, page specs “文献操作”):
 * the paper's id, its bibliography revision and fingerprint, and the
 * document version of its current text, one `key: value` a line under the
 * names the service and its MCP tools use. What is not at hand is left out.
 */
export function paperDiagnostics(
  item: LiteratureSearchItem | LiteratureDetail,
): string {
  const text =
    "primary_pdf" in item ? item.primary_pdf?.default_text : undefined;
  return [
    `literature_id: ${item.literature.literature_id}`,
    `metadata_revision: ${item.metadata_revision}`,
    `metadata_sha256: ${item.metadata_sha256}`,
    ...(text ? [`document_version_id: ${text.document_version_id}`] : []),
  ].join("\n");
}
