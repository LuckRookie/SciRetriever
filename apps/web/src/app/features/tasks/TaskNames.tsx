import type { TaskSummary } from "@sciretriever/contracts";
import { RichTitle } from "../../components/index.js";
import {
  resultParts,
  taskNameParts,
  type ResultPart,
} from "../../data/task-text.js";

/** “获取 PDF · 标题 等 6 篇”, the title set as titles are. */
export function TaskName({
  summary,
  counted = false,
}: {
  summary: Pick<TaskSummary, "kind" | "subject">;
  counted?: boolean;
}) {
  const { kind, title, rest } = taskNameParts(summary, counted);
  return (
    <>
      {kind}
      {title || rest ? " · " : null}
      {title ? (
        <span data-literature="">
          <RichTitle parts={title} />
        </span>
      ) : (
        rest
      )}
    </>
  );
}
export function ResultText({ parts }: { parts: readonly ResultPart[] }) {
  return (
    <>
      {parts.map(({ text, tone }, index) => (
        <span key={text}>
          {index ? " · " : null}
          {tone === "problem" ? (
            <em>{text}</em>
          ) : tone ? (
            <span data-tone={tone}>{text}</span>
          ) : (
            text
          )}
        </span>
      ))}
    </>
  );
}
export const TaskResult = ({ summary }: { summary: TaskSummary }) => (
  <ResultText parts={resultParts(summary)} />
);
