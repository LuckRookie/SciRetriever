import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { ApiError } from "../../data/api.js";
import {
  emptyQuery,
  libraryCount,
  paperTitleParts,
  searchLibrary,
  withWords,
} from "../../data/library.js";
import { queryKeys, useApi } from "../../data/query.js";
import { citePaper } from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { MaterialLevelBadge } from "../bibliography/material-level.js";
import { doiKey, entryMatches, type BibEntry } from "./latex.js";
import type { WritingSession } from "./session.js";

const PAUSE_MS = 150;
const LISTED = 6;
const paperDoi = (item: LiteratureSearchItem) =>
  doiKey(
    item.literature.metadata.identifiers.find((id) => id.namespace === "doi")
      ?.value ?? "",
  );

/** Text with the words looked for in the evidence yellow. */
function Marked({ text, words }: { text: string; words: string }) {
  const looked = words
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  if (!looked.length) return text;
  return text
    .split(new RegExp(`(${looked.join("|")})`, "giu"))
    .map((piece, i) =>
      i % 2 ? (
        <mark key={i}>{piece}</mark>
      ) : (
        <Fragment key={i}>{piece}</Fragment>
      ),
    );
}
type TitlePart = ReturnType<typeof paperTitleParts>[number];
function MarkedTitle({
  parts,
  words,
}: {
  parts: readonly TitlePart[];
  words: string;
}): ReactNode {
  return parts.map((part, i) =>
    typeof part === "string" ? (
      <Marked key={i} text={part} words={words} />
    ) : part.tag === "sub" ? (
      <sub key={i}>
        <MarkedTitle parts={part.parts} words={words} />
      </sub>
    ) : part.tag === "sup" ? (
      <sup key={i}>
        <MarkedTitle parts={part.parts} words={words} />
      </sup>
    ) : (
      <i key={i}>
        <MarkedTitle parts={part.parts} words={words} />
      </i>
    ),
  );
}
/** Feldner, Meng, Lang 等 · _期刊_ · 2011 */
function Source({
  authors,
  journal,
  year,
  words,
}: {
  authors: readonly string[];
  journal: string | null;
  year: string | number | null;
  words: string;
}) {
  const names = authors.slice(0, 3).join(", ");
  return (
    <span className="cite-source">
      {names ? (
        <Marked
          text={names + (authors.length > 3 ? " 等" : "")}
          words={words}
        />
      ) : (
        "作者未提供"
      )}
      {journal ? (
        <>
          {" · "}
          <i>{journal}</i>
        </>
      ) : null}
      {year ? ` · ${year}` : ""}
    </span>
  );
}

type Item =
  | { readonly kind: "here"; readonly entry: BibEntry }
  | { readonly kind: "library"; readonly item: LiteratureSearchItem };
const itemKey = (item: Item) =>
  item.kind === "here" ? item.entry.key : item.item.literature.literature_id;

function Option({
  item,
  words,
  bibFile,
  chosen,
  busy,
  onPoint,
  onPick,
}: {
  item: Item;
  words: string;
  bibFile: string;
  chosen: boolean;
  busy: boolean;
  onPoint: (event: PointerEvent) => void;
  onPick: () => void;
}) {
  return (
    <div
      role="option"
      className="cite-option"
      aria-selected={chosen}
      aria-busy={busy}
      onPointerMove={onPoint}
      onClick={onPick}
    >
      {item.kind === "here" ? (
        <>
          <span className="cite-title">
            <Marked text={item.entry.title || item.entry.key} words={words} />
          </span>
          <Source {...item.entry} words={words} />
          <code>{item.entry.key}</code>
        </>
      ) : (
        <>
          <span className="cite-title">
            <MarkedTitle parts={paperTitleParts(item.item)} words={words} />
          </span>
          <Source
            authors={item.item.literature.metadata.authors.map(
              (author) => author.family_name || author.display_name || "",
            )}
            journal={item.item.literature.metadata.venue ?? null}
            year={item.item.literature.metadata.publication_year ?? null}
            words={words}
          />
          {busy ? (
            <span className="ui-spinner" aria-label={`正在写进 ${bibFile}`} />
          ) : item.item.literature.status === "UNREVIEWED" ? null : (
            <MaterialLevelBadge item={item.item} />
          )}
        </>
      )}
    </div>
  );
}

/** What stands under the papers: how the search went, and what the keys do. */
function Foot({
  said,
  failure,
  chosen,
  bibFile,
}: {
  said: string | null;
  failure: string | null;
  chosen: Item | undefined;
  bibFile: string;
}) {
  return (
    <>
      {said ? (
        <p className="cite-said" role="status">
          {said}
        </p>
      ) : null}
      {failure ? (
        <p className="cite-failure" role="alert">
          没有插入：{failure}
        </p>
      ) : null}
      {chosen ? (
        <footer aria-hidden="true">
          <span>
            ↵ {chosen.kind === "here" ? "插入" : `插入并写进 ${bibFile}`}
          </span>
          <span>Esc 关闭</span>
        </footer>
      ) : null}
    </>
  );
}

/** The person's own library, asked for these words. */
function useFound(term: string) {
  const api = useApi();
  return useQuery({
    queryKey: [...queryKeys.library, "cite", term],
    queryFn: ({ signal }) =>
      searchLibrary(
        api,
        withWords({ ...emptyQuery(), collection_scope: "collected" }, term),
        "relevance",
        null,
        signal,
        LISTED,
      ),
    enabled: term !== "",
    retry: false,
    placeholderData: keepPreviousData,
  });
}
/** What there is to say of the library when it lists nothing, or null. */
function saidOf(
  found: ReturnType<typeof useFound>,
  {
    words,
    settling,
    here,
    papers,
  }: { words: string; settling: boolean; here: number; papers: number },
): string | null {
  const away =
    found.error instanceof ApiError &&
    ["library-unavailable", "library-restarting"].includes(found.error.code);
  return !words
    ? here
      ? null
      : "输入题名、作者或年份，在你的文献库里找。"
    : found.isError
      ? away
        ? "文献库暂时打不开；稿子里已有的照样能引用。"
        : "文献库没有查成，请再试一次。"
      : !found.data
        ? "正在找…"
        : papers
          ? null
          : settling
            ? "正在找…"
            : here && found.data.total
              ? "库里符合的，稿子里都有了。"
              : "库里没有找到。";
}

/**
 * The papers to cite for the words at the cursor (page specs “引用”): first
 * those the manuscript has, then the person's own library. The editor keeps
 * the focus and lends its keys (`keys`). A failure leaves the source as it
 * is and says why here. The library may be away; what is here still works.
 */
export function CiteList({
  words,
  session,
  bibFile,
  keys,
  onPick,
  onClose,
}: {
  words: string;
  session: WritingSession;
  bibFile: string;
  keys: RefObject<
    ((key: "up" | "down" | "enter" | "escape") => boolean) | null
  >;
  onPick: (key: string, added: string | null) => void;
  onClose: () => void;
}) {
  const api = useApi(),
    list = useRef<HTMLDivElement>(null),
    pointer = useRef<readonly [number, number]>(null);
  const [term, setTerm] = useState(words),
    [active, setActive] = useState(0),
    [busy, setBusy] = useState<string | null>(null),
    [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    setActive(0);
    setFailure(null);
    const timer = setTimeout(() => setTerm(words), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [words]);
  const found = useFound(term);
  const entries = session.entries();
  const here = entries
    .filter((entry) => !words || entryMatches(entry, words))
    .slice(0, LISTED);
  const dois = new Set(entries.map((entry) => entry.doi).filter(Boolean));
  const papers =
    words && found.data
      ? found.data.items.filter((item) => !dois.has(paperDoi(item)))
      : [];
  const settling = words !== term || found.isPlaceholderData || found.isLoading;
  const items: Item[] = [
    ...here.map((entry) => ({ kind: "here", entry }) as const),
    ...papers.map((item) => ({ kind: "library", item }) as const),
  ];
  const chosen = Math.min(active, items.length - 1),
    current = items[chosen];
  const pick = async (item: Item) => {
    if (busy) return;
    if (item.kind === "here") return onPick(item.entry.key, null);
    setBusy(itemKey(item));
    setFailure(null);
    try {
      const { key, added, bib_file } = await citePaper(
        api,
        session.id,
        item.item.literature.literature_id,
      );
      onPick(key, added ? bib_file : null);
    } catch (error) {
      setFailure(errorMessage(error));
      setBusy(null);
    }
  };
  keys.current = (key) => {
    if (key === "escape") onClose();
    else if (key === "enter") {
      // Pressed before the answer for these very words: not a stale paper.
      if (current && !(current.kind === "library" && settling))
        void pick(current);
      else if (!settling) return false;
    } else {
      if (!items.length) return false;
      const step = key === "down" ? 1 : -1;
      // Drawn at once: an Enter right behind it takes the one it moved to.
      flushSync(() => setActive((chosen + step + items.length) % items.length));
    }
    return true;
  };
  useEffect(
    () => () => {
      keys.current = null;
    },
    [keys],
  );
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [chosen]);
  const row = (item: Item, index: number) => (
    <Option
      key={itemKey(item)}
      item={item}
      words={words}
      bibFile={bibFile}
      chosen={index === chosen}
      busy={busy === itemKey(item)}
      onPoint={({ clientX, clientY }) => {
        // The list opening under a pointer at rest is not a choice.
        const from = pointer.current;
        pointer.current = [clientX, clientY];
        if (from && (from[0] !== clientX || from[1] !== clientY))
          setActive(index);
      }}
      onPick={() => void pick(item)}
    />
  );
  const said = saidOf(found, {
    words,
    settling,
    here: here.length,
    papers: papers.length,
  });
  return (
    // The editor keeps the focus while the list is pressed.
    <div className="cite-list" onMouseDown={(event) => event.preventDefault()}>
      <div ref={list} role="listbox" aria-label="引用的文献">
        {here.length ? (
          <>
            <p className="cite-group">稿子里已有的</p>
            {here.map((entry, i) => row({ kind: "here", entry }, i))}
          </>
        ) : null}
        {words ? (
          <p className="cite-group">
            你的文献库
            {papers.length && found.data
              ? // Those the manuscript has are listed above, not counted twice.
                ` · ${libraryCount(found.data.total - (found.data.items.length - papers.length), { truncated: found.data.truncated, incomplete: found.data.scanIncomplete }, "篇")}`
              : ""}
          </p>
        ) : null}
        {papers.map((item, i) =>
          row({ kind: "library", item }, here.length + i),
        )}
      </div>
      <Foot said={said} failure={failure} chosen={current} bibFile={bibFile} />
    </div>
  );
}
