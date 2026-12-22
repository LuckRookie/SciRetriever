import { lazy, Suspense } from "react";
import type { ExcerptPiece } from "./excerpt-pieces.js";

/**
 * The reader's own drawing of a formula, loaded with the first one seen; as
 * it is written when that cannot be loaded.
 */
const Formula = lazy(() =>
  import("../../../reading/markdown.js").then(
    ({ formulaHtml }) => ({
      default: ({ text }: { text: string }) => (
        <span dangerouslySetInnerHTML={{ __html: formulaHtml(text) }} />
      ),
    }),
    () => ({ default: ({ text }: { text: string }) => <span>{text}</span> }),
  ),
);

/** Quoted text with its formulas drawn and its matches in the evidence yellow. */
export function Excerpt({ pieces }: { pieces: readonly ExcerptPiece[] }) {
  return pieces.map(({ text, formula, hit }, i) => {
    const shown = formula ? (
      <Suspense fallback={text}>
        <Formula text={text} />
      </Suspense>
    ) : (
      text
    );
    return hit ? (
      <mark key={i} className="search-hit">
        {shown}
      </mark>
    ) : (
      <span key={i}>{shown}</span>
    );
  });
}
