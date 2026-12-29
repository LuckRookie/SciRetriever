import type { LibrarySearchPage } from "@sciretriever/contracts";
import type { SamePaper } from "../../literature/partial-search.js";
import {
  onePerPaperOf,
  type OtherRecord,
  type RecordKind,
} from "../../literature/same-paper.js";
import { clip } from "../agent-tool.js";
import { named } from "../read/voice.js";

/** Of a listed paper: where it stands on its page, and its other records. */
export interface PageRow {
  readonly at: number;
  readonly same_paper?: SamePaper | undefined;
}
/**
 * One record for each paper of a page that storage gave as it is. Records on
 * other pages are not known here, so `read`, like the page's count, is of
 * records.
 */
export function onePerPaperIn<Page extends LibrarySearchPage>(page: Page) {
  const at = new Map<string, number>(
      page.items.map((item, i) => [item.literature.literature_id, i]),
    ),
    shown = onePerPaperOf(page.items);
  return {
    ...page,
    read: page.items.length,
    items: shown.map((record) => page.items[at.get(record.literature_id)!]!),
    rows: shown.map(
      ({ place, kind, others }): PageRow => ({
        at: at.get(place)!,
        ...(others.length ? { same_paper: { kind, others } } : {}),
      }),
    ),
  };
}

const NAMED = 3;
/** What a record is, to someone who sees the listed one. */
const KINDS: Record<Exclude<RecordKind, "paper">, string> = {
  unnumbered: "没有 DOI 的书目",
  german: "《Angew. Chem.》德文版",
  preprint: "预印本",
  cheminform: "ChemInform 摘要",
  supporting: "补充材料",
};
const PAPER: Record<RecordKind, string> = {
  paper: "另一个 DOI",
  unnumbered: "有 DOI 的书目",
  german: "英文版",
  preprint: "正式发表的",
  cheminform: "论文本身",
  supporting: "论文本身",
};
const kindOf = ({ kind }: OtherRecord, listed: RecordKind) =>
  kind === "paper" ? PAPER[listed] : KINDS[kind];

/** `补充材料 5 条（10.1/a.s002、10.1/a.s003、10.1/a.s004 等）`. */
export function otherRecords({ kind: listed, others }: SamePaper): string {
  const kinds = new Map<string, string[]>();
  let left = NAMED;
  for (const other of others) {
    const kind = kindOf(other, listed),
      ids = kinds.get(kind) ?? [];
    ids.push(
      left-- > 0 ? clip(named(other.doi ?? other.literature_id), 120) : "",
    );
    kinds.set(kind, ids);
  }
  return `同一篇另有 ${others.length} 条记录没有列出：${[...kinds]
    .map(([kind, ids]) => {
      const some = ids.filter(Boolean),
        and = some.length < ids.length ? " 等" : "";
      return `${kind} ${ids.length} 条${some.length ? `（${some.join("、")}${and}）` : ""}`;
    })
    .join("，")}`;
}
