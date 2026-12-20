import type { GeneratedKnowledgeContextItem } from "@sciretriever/contracts";
import type { ReactNode } from "react";
import { Badge } from "../../components/index.js";
import { fieldValue } from "../processing/result-shape.js";
import { coverageNote, staleReason } from "./hits.js";

/**
 * A record hit's fields, one per line: the field's name (its label, or its
 * key when the operator gave none) and the value in words (2-B16).
 */
export function HitFields({
  item,
  highlight,
}: {
  item: GeneratedKnowledgeContextItem;
  highlight: (text: string) => ReactNode;
}) {
  return (
    <dl className="retrieval-fields" data-testid="retrieval-text">
      {item.fields.map((field) => (
        <div key={field.key}>
          <dt>{field.label ?? field.key}</dt>
          <dd data-missing={field.value === null || undefined}>
            {highlight(fieldValue(field.value, field.missing_reason))}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A result hit's notes after its place: “已过时” and why, and its coverage. */
export function ResultNotes({ item }: { item: GeneratedKnowledgeContextItem }) {
  const stale = staleReason(item),
    coverage = coverageNote(item);
  return (
    <>
      {coverage ? (
        <span className="retrieval-level" data-testid="retrieval-coverage">
          {coverage}
        </span>
      ) : null}
      {stale ? (
        <span className="retrieval-stale" data-testid="retrieval-stale">
          <Badge status="stale" />
          {stale}
        </span>
      ) : null}
    </>
  );
}
