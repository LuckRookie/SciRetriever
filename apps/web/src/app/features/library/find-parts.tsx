import { useState, type CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { ConfirmDialog } from "../../components/index.js";
import { progress } from "../../data/progress.js";
import { useApi } from "../../data/query.js";
import { usePresenceList } from "../../motion/templates.js";
import { errorMessage } from "../../strings.js";
import {
  discoveryConfirm,
  discoverySources,
  runDiscovery,
  topicRunName,
} from "../intake/discovery-run.js";
import { SubmitNote } from "../intake/SubmitNote.js";
import {
  readSourceDirectory,
  sourceDirectoryKey,
} from "../sources/SourceDirectory.js";
import type { FindLine } from "./find-draft.js";
import { HeldLink } from "./find-held.js";
import { foundLabel } from "./find-lines.js";
import { handOn } from "./find-work.js";

/** A topic run asks each source for at most this many (the 检索 form's default). */
const TOPIC_SCAN = 200;
/** Between one new line coming in and the next. */
const STAGGER_MS = 25;

/**
 * The lines above the 找 ball's box, each with what it was read as, a way
 * to the paper when the library has it already, and its ×. A line taken away is gone from the list at once; what fades out is
 * only its picture (增删, `usePresenceList`), which nothing can press.
 */
export function FindLines({
  lines,
  held,
  locked,
  onDrop,
}: {
  lines: readonly FindLine[];
  /** The library's papers, by the key of the line naming them. */
  held: ReadonlyMap<string, LiteratureSearchItem>;
  locked: boolean;
  onDrop: (id: number) => void;
}) {
  const rows = usePresenceList(lines, (line) => String(line.id));
  if (!rows.length) return null;
  let entering = 0;
  return (
    <ol className="find-lines" aria-label="要找的文献">
      {rows.map(({ key, item: line, state }) => {
        const leaving = state === "leave";
        const paper = line.found.kind ? held.get(line.found.key) : undefined;
        const style =
          state === "enter"
            ? ({
                animationDelay: `${Math.min(entering++, 6) * STAGGER_MS}ms`,
              } as CSSProperties)
            : undefined;
        return (
          <li
            key={key}
            data-state={state}
            data-bad={line.found.kind ? undefined : ""}
            aria-hidden={leaving || undefined}
            style={style}
          >
            <span className="find-line-text" title={line.text}>
              {line.text}
            </span>
            {paper ? (
              <HeldLink item={paper} className="find-link">
                库里已有
              </HeldLink>
            ) : null}
            <em>{foundLabel(line.found)}</em>
            <button
              type="button"
              aria-label={`去掉「${line.text}」`}
              disabled={locked || leaving}
              tabIndex={leaving ? -1 : undefined}
              onClick={() => onDrop(line.id)}
            >
              ×
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 按主题查找: the page “添加文献”'s confirmation, its topic filled in, asked here
 * so the library is not left. With no source in use, known so, nothing can
 * start, as on the 检索 form. Confirmed, the run starts and is followed in
 * “进行中” and by the ball's ring.
 */
export function TopicConfirm({
  query,
  onClose,
}: {
  query: string | null;
  onClose: (started: boolean) => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const directory = useQuery({
    queryKey: sourceDirectoryKey,
    queryFn: ({ signal }) => readSourceDirectory(api, signal),
    enabled: query !== null && api.kind === "workspace",
    retry: false,
  });
  const sources = directory.data
    ? discoverySources(directory.data, "topic")
    : null;
  const sourceless = sources?.length === 0;
  const scope = `“${query?.trim() ?? ""}” · 每个来源最多 ${TOPIC_SCAN} 条`;
  return (
    <ConfirmDialog
      {...discoveryConfirm("topic", scope, sources)}
      {...(sourceless
        ? {
            description: (
              <>
                新找到的文献存入文献池，供搜索选取，不自动下载 PDF。
                <SubmitNote unseeded={false} sourceless />
              </>
            ),
          }
        : {})}
      isOpen={query !== null}
      isConfirmDisabled={sourceless}
      onOpenChange={(open) => {
        if (!open && !pending) {
          setFailure("");
          onClose(false);
        }
      }}
      isPending={pending}
      errorMessage={failure}
      onConfirm={async () => {
        if (query === null || sourceless) return;
        setPending(true);
        setFailure("");
        try {
          const task = await runDiscovery(api, queries, topicRunName(query), {
            query: query.trim(),
            scan_limit: TOPIC_SCAN,
            year_from: null,
            year_to: null,
          });
          const item = task ? progress.byTask(task)?.id : undefined;
          if (item) handOn(item, null);
          onClose(true);
        } catch (error) {
          setFailure(errorMessage(error));
        } finally {
          setPending(false);
        }
      }}
    />
  );
}
