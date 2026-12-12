import { useQuery } from "@tanstack/react-query";
import {
  parseStructureAnnotation,
  type StructureAnnotation,
  type StructureFigure,
} from "@sciretriever/contracts";
import { readAnnotationText } from "../../../reading/transport.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";

/**
 * The proofread version's structure annotation: its figures for the outline
 * (reading-experience 1.6) and its reference list for “关联” (3.7). The read
 * is the one the PDF's links share (session memory). A version without a
 * usable annotation answers null; a failure to reach it is an error.
 */
export function useStructureAnnotation(
  document: string | null,
  enabled: boolean,
) {
  const api = useApi();
  return useQuery({
    queryKey: ["document", "annotation", document],
    enabled: enabled && !!document,
    retry: false,
    queryFn: async ({ signal }): Promise<StructureAnnotation | null> => {
      try {
        return parseStructureAnnotation(
          JSON.parse(
            (await readAnnotationText({ api, signal }, document!, null)).text,
          ),
        );
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.kind === "business" &&
          /annotation-(?:missing|invalid)/u.test(
            `${error.code} ${error.message}`,
          )
        )
          return null;
        throw error;
      }
    },
  });
}

const FIGURE_KINDS: Record<StructureFigure["kind"], string> = {
  figure: "图",
  table: "表",
  scheme: "图式",
};
/** A figure as the outline lists it: its own label, else its kind and number. */
export function figureLabel(
  figure: StructureFigure,
  figures: readonly StructureFigure[],
): string {
  if (figure.label) return figure.label;
  const same = figures.filter((f) => f.kind === figure.kind);
  return `${FIGURE_KINDS[figure.kind]} ${same.indexOf(figure) + 1}`;
}
