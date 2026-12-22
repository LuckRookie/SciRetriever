import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { RichTitle } from "../../components/index.js";
import { paperAuthors, paperTitleParts } from "../../data/library.js";
import { MaterialLevelBadge } from "./material-level.js";
import "./paper-line.css";

/**
 * A paper in a short list to pick from (the command palette, the 找 ball):
 * its title, then authors · journal · year, and its material badge. The
 * element around it, with the class `paper-line`, is what is pressed.
 */
export function PaperLine({ item }: { item: LiteratureSearchItem }) {
  const { metadata, status } = item.literature;
  return (
    <>
      <span className="paper-line-title">
        <RichTitle parts={paperTitleParts(item)} />
      </span>
      <span className="paper-line-citation">
        <span>
          {paperAuthors(item)} · {metadata.venue ?? "期刊未提供"}
        </span>
        {/* Cut short, the line loses its journal or authors, not its year. */}
        <span className="paper-line-year">
          {" · "}
          {metadata.publication_year ?? "年份未提供"}
        </span>
      </span>
      {status === "UNREVIEWED" && !item.needs_manual_pdf ? null : (
        <MaterialLevelBadge item={item} />
      )}
    </>
  );
}
