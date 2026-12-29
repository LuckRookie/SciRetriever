import { useQueryClient } from "@tanstack/react-query";
import { TRANSLATION_DEFAULT_LANGUAGE } from "@sciretriever/contracts";
import { randomId } from "../../../browser-platform.js";
import { archiveQuery, archiveWrite, rows } from "../../data/archive.js";
import { createTask } from "../../data/operations.js";
import {
  answeredTask,
  paperSubject,
  trackTask,
} from "../../data/progress-tasks.js";
import { useApi } from "../../data/query.js";
import { translationLanguage } from "../reader/input/translation-language.js";

/** 重做 of the steps some open items name: what is done stays (technical 04, 6.8). */
const redoIssues = (issue_ids: readonly string[]) => ({
  operation: "resolve",
  request: { issue_ids: [...issue_ids], resolution: "redo" },
});

/**
 * “重做” of papers whose full text did not come about: the steps their open
 * items name, and for those without one, parsing and translation from the
 * start. Followed in “进行中”.
 */
export function useRedo() {
  const api = useApi(),
    queries = useQueryClient();
  const follow = (
    papers: readonly string[],
    start: () => Promise<string | null>,
  ) =>
    trackTask(
      {
        ...paperSubject("重做解析全文", papers),
        stage: "排队中",
        kind: "parse",
        literatureIds: papers,
      },
      start,
      { noTask: "无需重做的步骤", ending: () => ({ result: "已重做" }) },
    );
  return async (
    papers: readonly {
      readonly literature_id: string;
      /** Its open item; `undefined` when it is still to be looked up. */
      readonly issue_id?: string | null;
    }[],
  ) => {
    const issues: string[] = [],
      withIssue: string[] = [],
      without: string[] = [];
    for (const { literature_id, issue_id } of papers) {
      const own =
        issue_id === undefined
          ? rows(
              await archiveQuery(api, "archive", {
                operation: "issues",
                request: { offset: 0, limit: 50, literature_id },
              }),
            ).map((issue) => String(issue.issue_id))
          : issue_id === null
            ? []
            : [issue_id];
      issues.push(...own);
      (own.length ? withIssue : without).push(literature_id);
    }
    if (issues.length)
      await follow(withIssue, async () =>
        answeredTask(await archiveWrite(api, "archive", redoIssues(issues))),
      );
    if (without.length)
      await follow(without, () =>
        createTask(
          {
            api,
            signal: new AbortController().signal,
            notify: () => {},
            onTasksChanged: () => {},
          },
          {
            kind: "parse-documents",
            idempotency_key: randomId(),
            selector: { kind: "literatures", literature_ids: without },
            translate: {
              target_language:
                translationLanguage.get() ?? TRANSLATION_DEFAULT_LANGUAGE,
            },
          },
        ),
      );
    for (const queryKey of [["tasks"], ["archive"], ["literature"]])
      void queries.invalidateQueries({ queryKey });
  };
}
