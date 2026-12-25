import { Fragment } from "react";
import { RichTitle } from "../../components/index.js";
import { rows } from "../../data/archive.js";
import { activeLive, livePhrase, liveShort } from "../../data/live-steps.js";
import { record } from "../../data/wire.js";
import { useTaskRun } from "./TaskRun.js";
import { liveSteps, stepLines } from "./run-steps.js";
import { ReadNow, useReadable } from "./RunReadable.js";

const count = new Intl.NumberFormat("zh-CN");

function useRunItems(id: string) {
  const run = useTaskRun(id);
  return run.data?.pages.flatMap((p) => (p ? rows(p) : [])) ?? [];
}

/**
 * A one-paper task in progress (page specs “进行中”): the step it is on, a
 * bar by pages or an indeterminate one, the steps of this run in a line, and
 * what can be read already. Without a step yet (or a run with no steps) it
 * says only that it is working.
 */
export function PaperNow({ id, now }: { id: string; now: number }) {
  const item = useRunItems(id)[0];
  const readable = useReadable(item, true);
  const parts = item ? stepLines(item, false) : [],
    lives = liveSteps(parts),
    // The bar follows the first step at work; the steps' line is its material's.
    live = lives[0],
    part = parts.find((p) => p.steps.some((s) => s.live));
  if (!part || !live)
    return (
      <>
        <p className="task-summary-headline">正在处理</p>
        <ReadNow readable={readable} task={id} />
      </>
    );
  return (
    <>
      <p className="task-summary-headline">{livePhrase(lives, now)}</p>
      <span
        className="task-summary-progress"
        aria-hidden="true"
        data-indeterminate={live.pages ? undefined : ""}
      >
        <i
          style={
            live.pages
              ? { width: `${(live.pages.done / live.pages.total) * 100}%` }
              : undefined
          }
        />
      </span>
      <p className="task-summary-steps" aria-label="各步">
        {part.steps.map((s, i) => (
          <Fragment key={s.step}>
            {i ? <span className="task-summary-step-gap"> › </span> : null}
            <span data-status={s.live ? "live" : s.status}>
              {s.name}
              {s.failed ? (
                <span className="problem-label"> {s.text}</span>
              ) : s.status === "done" || s.status === "unavailable" ? (
                s.text && ` ${s.text}`
              ) : null}
            </span>
          </Fragment>
        ))}
      </p>
      <ReadNow readable={readable} task={id} />
    </>
  );
}

/**
 * “正在：《标题》 校对 5 / 18 页 · 《标题》 翻译、对应译文 · 等 2 篇” for a task over many
 * papers, from the whole task's targets at work (task-run's `active`), not
 * from the page of papers loaded below.
 */
export function PapersNow({ id }: { id: string }) {
  const run = useTaskRun(id);
  const first = run.data?.pages[0];
  const active = first?.active ? record(first.active, "active") : null;
  const named = active ? rows(active).map(activeLive) : [];
  if (!active || !named.length) return null;
  const rest = Number(active.count) - named.length;
  return (
    <p className="task-summary-doing">
      正在：
      {named.map(({ title, lives }, i) => (
        <Fragment key={i}>
          {i ? " · " : null}《<RichTitle parts={title} />》{" "}
          {lives.map(liveShort).join("、")}
        </Fragment>
      ))}
      {rest > 0 ? ` · 等 ${count.format(rest)} 篇` : null}
    </p>
  );
}
