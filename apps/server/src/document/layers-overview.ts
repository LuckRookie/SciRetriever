import type { DocumentLayersRequest } from "@sciretriever/contracts";
import {
  type LayersReader,
  layersMarkdownHeader,
  layersMarkdownPoint,
  layersMarkdownSection,
} from "../layers/read.js";

/**
 * Build the `layers(overview)` response.
 * - `detail: "full"` (default on HTTP/Web): includes per-section `points`.
 * - `detail: "brief"` (default on MCP): paper-level overview + section summaries (`节旨`) only.
 */
export function buildLayersOverview(
  common: Record<string, unknown>,
  marks: Record<string, unknown>,
  reader: LayersReader,
  title: string | null,
  request: DocumentLayersRequest,
  totalPoints: number,
): unknown {
  const brief = request.detail === "brief";
  const rawSections = reader.sections();
  const sections = brief
    ? rawSections.map((section) => ({ ...section, points: [] }))
    : rawSections;
  if (request.format === "markdown") {
    let markdown = layersMarkdownHeader(title, reader, request.text);
    for (const section of sections) {
      markdown += layersMarkdownSection(section);
      if (!brief)
        for (const p of section.points)
          markdown += layersMarkdownPoint(p, null) + "\n";
    }
    return {
      ...common,
      format: "markdown" as const,
      markdown: markdown.trimEnd() + "\n",
      total: totalPoints,
      next_cursor: null,
      ...marks,
    };
  }
  return {
    ...common,
    format: "json" as const,
    title,
    keywords: reader.keywords(),
    summary: reader.summary(),
    primary: reader.primary(),
    data: reader.data(),
    limits: reader.limits(),
    advice: reader.advice(),
    sections,
    ...marks,
  };
}
