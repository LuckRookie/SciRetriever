import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TextLevel } from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import { rows } from "../../data/archive.js";
import { readLiterature } from "../../data/library.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import type { JsonRecord } from "../../data/wire.js";
import { useShell } from "../../shell/context.js";

const RANK: Readonly<Record<TextLevel, number>> = { draft: 1, proofread: 2 };
/**
 * The better of two text levels. Once this page has seen a proofread text it
 * keeps saying so (page specs “进行中”), even if a later read finds a newer
 * draft made the default while the paper is parsed again.
 */
export function betterLevel(
  seen: TextLevel | null,
  read: TextLevel | null,
): TextLevel | null {
  return read && (!seen || RANK[read] > RANK[seen]) ? read : seen;
}

/** “可以先读：未校对的全文” or “可以先读：已校对的全文”. */
export const readablePhrase = (level: TextLevel) =>
  `可以先读：${level === "draft" ? "未校对" : "已校对"}的全文`;

const TARGET_ENDED = ["completed", "failed", "skipped", "interrupted"];
interface Readable {
  readonly paper: string;
  readonly level: TextLevel;
}

/**
 * Whether a paper this running parse is working on can already be read, and
 * how far: the level of its default text as the library reads it (technical
 * 06 `text_level`), not a guess from the step names. Read again at the task's
 * pace until a proofread text is there; a paper not started in this run, an
 * ended one or a task no longer running says nothing.
 */
export function useReadable(
  item: JsonRecord | undefined,
  running: boolean,
): Readable | null {
  const api = useApi();
  const first = item ? rows(item, "literatures")[0]?.literature_id : null;
  const paper = typeof first === "string" ? first : null;
  const atWork =
    running &&
    !!paper &&
    !!item?.archive &&
    rows(item, "steps").length > 0 &&
    !TARGET_ENDED.includes(String(item.status));
  const [seen, setSeen] = useState<TextLevel | null>(null);
  const detail = useQuery({
    queryKey: ["literature", paper],
    queryFn: ({ signal }) => readLiterature(api, paper!, signal),
    enabled: atWork,
    refetchInterval: (query) =>
      pacedInterval(query, atWork && seen !== "proofread" ? 3000 : false),
  });
  const level = betterLevel(seen, detail.data?.text_level ?? null);
  if (level !== seen) setSeen(level);
  return atWork && level ? { paper: paper!, level } : null;
}

/** A one-paper task's line under its steps: what can be read now, and the way in. */
export function ReadNow({
  readable,
  task,
}: {
  readable: Readable | null;
  task: string;
}) {
  const shell = useShell();
  if (!readable) return null;
  return (
    <p className="task-summary-readable">
      {readablePhrase(readable.level)}
      <Button
        variant="text"
        size="compact"
        onPress={() => shell.openPaper(readable.paper, "doc", { task })}
      >
        打开阅读
      </Button>
    </p>
  );
}
