import { abstractsAdded, type AbstractSource } from "@sciretriever/contracts";
import { lines } from "../agent-tool.js";
import { until } from "../look/ago.js";
import { each, SOURCE_NAMES } from "../work/abstracts.js";
import type { Task } from "./task.js";

type Abstracts = NonNullable<Task["abstracts"]>;

/** In one line, for the list. */
export function abstractsLine({ total, progress }: Abstracts): string {
  const added = progress ? abstractsAdded(progress) : 0;
  return `共 ${each(total)} 篇，补上 ${each(added)} 篇，来源没有的 ${each(progress?.settled ?? 0)} 篇`;
}

/** How far each source is, and what it waits for. */
export function abstractsHead(
  { total, sources, progress }: Abstracts,
  status: string,
): string {
  const at = progress?.source ?? 0,
    added = progress ? abstractsAdded(progress) : 0,
    settled = progress?.settled ?? 0,
    open = Math.max(0, total - added - settled),
    waiting = progress?.waiting,
    name = waiting && SOURCE_NAMES[waiting.source],
    row = (source: AbstractSource, n: number) => {
      const { added = 0, none = 0 } = progress?.counts[source] ?? {},
        so = `查了 ${each(added + none)} 篇，补上 ${each(added)} 篇，它没有的 ${each(none)} 篇`;
      return `- ${SOURCE_NAMES[source]}：${
        n < at || progress?.finished
          ? `${so}。查完了`
          : n > at
            ? "还没有开始，前一个查完以后问它没有的那些"
            : so
      }。`;
    };
  return lines([
    `没有摘要的共 ${each(total)} 篇：补上 ${each(added)} 篇，来源都没有的 ${each(settled)} 篇${progress?.finished ? "" : `，还没有结果的 ${each(open)} 篇`}。`,
    ...sources.map(row),
    waiting &&
      ["running", "paused"].includes(status) &&
      `${name} ${waiting.code === "metadata-provider-rate-limited" ? "这一段的额度用完了，或限制了访问次数" : "暂时连不上"}，${waiting.until ? `${until(waiting.until)}可以接着查` : "过一会儿可以接着查"}。${status === "paused" ? "先停在这里，这不算失败，到时候要有人让它接着做。" : "它自己在等，不用管。"}`,
  ]);
}
