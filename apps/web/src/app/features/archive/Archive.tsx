import { UsageEstimate } from "../processing/UsageEstimate.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  Disclosure,
  ErrorNotice,
  Menu,
  Select,
  Skeleton,
  RichTitle,
  useCopyDiagnostics,
} from "../../components/index.js";
import { archiveQuery, rows, useArchiveAction } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { readLiterature, paperTitleParts } from "../../data/library.js";
import { record } from "../../data/wire.js";
import { navigate, useUrlState } from "../../data/url.js";
import {
  archiveStrings,
  errorMessage,
  issueTitle,
  problemPhrase,
  translationIssueHint,
} from "../../strings.js";
import { Assignment } from "../tags/Assignment.js";
import { MetadataFields } from "./MetadataFields.js";
import {
  answeredTask,
  openPaperAction,
  paperSubject,
  trackTask,
} from "../../data/progress-tasks.js";
import { TaskPage } from "../tasks/TaskPage.js";
import "./archive.css";
function PaperName({ id }: { id: string }) {
  const api = useApi();
  const q = useQuery({
    queryKey: ["literature", id],
    queryFn: ({ signal }) => readLiterature(api, id, signal),
  });
  return (
    <span>
      {q.data ? <RichTitle parts={paperTitleParts(q.data)} /> : "文献记录"}
    </span>
  );
}
export default function Archive() {
  const api = useApi(),
    action = useArchiveAction();
  // One paper's issues, opened from a task's “查看解析待补” (2-B6).
  const focus = useUrlState().parameters.get("focusLiterature");
  const [offset, setOffset] = useState(0),
    [reason, setReason] = useState(""),
    [selected, setSelected] = useState<ReadonlySet<string>>(new Set()),
    [editing, setEditing] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["archive", "issues", focus, reason, offset],
    queryFn: async ({ signal }) =>
      record(
        await archiveQuery(
          api,
          "archive",
          {
            operation: "issues",
            request: {
              offset,
              limit: 50,
              ...(reason ? { reason } : {}),
              ...(focus ? { literature_id: focus } : {}),
            },
          },
          signal,
        ),
        "archive issues",
      ),
    refetchInterval: (query) => pacedInterval(query, 10000),
  });
  const stats = useQuery({
    queryKey: ["archive", "stats"],
    queryFn: async ({ signal }) =>
      record(
        await archiveQuery(
          api,
          "archive",
          { operation: "stats", request: {} },
          signal,
        ),
        "archive stats",
      ),
  });
  const issues = query.data ? rows(query.data) : [],
    groups = query.data ? rows(query.data, "groups") : [],
    reasons = groups.map((g) => String(g.reason));
  /**
   * 重做 (technical 04 §6.8): the build again for these papers, the skipped
   * steps done and what is done kept; followed in “进行中”. 忽略: the items
   * leave the list, nothing made up for them.
   */
  const resolve = async (
    ids: readonly string[],
    resolution: "redo" | "acknowledge",
  ) => {
    const papers = [
      ...new Set(
        issues
          .filter((issue) => ids.includes(String(issue.issue_id)))
          .map((issue) => String(issue.literature_id)),
      ),
    ];
    const request = {
      name: "archive",
      request: {
        operation: "resolve",
        request: { issue_ids: [...ids], resolution },
      },
    };
    if (resolution === "acknowledge") await action.mutateAsync(request);
    else
      await trackTask(
        {
          ...paperSubject("重做解析全文", papers),
          stage: "排队中",
          kind: "parse",
          literatureIds: papers,
        },
        async () => answeredTask(await action.mutateAsync(request)),
        {
          noTask: "无需重做的步骤",
          ending: () => ({
            result: "已重做",
            actions:
              papers.length === 1 ? [openPaperAction(papers[0]!, "打开")] : [],
          }),
        },
      );
    setSelected((prior) => {
      const next = new Set(prior);
      for (const id of ids) next.delete(id);
      return next;
    });
  };
  const stepName = archiveStepName;
  const byReason = [
    ...issues
      .reduce((map, issue) => {
        // Different codes can share one problem; group by its phrase.
        const key = issueTitle(
          String(issue.reason),
          stepName(String(issue.step)),
        );
        map.set(key, [...(map.get(key) ?? []), issue]);
        return map;
      }, new Map<string, typeof issues>())
      .entries(),
  ];
  const paging = offset > 0 || query.data?.next_offset != null;
  return (
    <TaskPage tab="archive" className="feature-page archive-page">
      {query.error || action.error ? (
        <ErrorNotice
          message={errorMessage(query.error ?? action.error)}
          onRetry={() => query.refetch().then(() => {})}
        />
      ) : null}
      {query.isPending ? (
        <Skeleton label="正在读取需处理的问题" />
      ) : !issues.length && !reason && offset === 0 ? (
        <p className="archive-empty">{archiveStrings.empty}。</p>
      ) : (
        <>
          <div className="archive-toolbar">
            <Select
              label="问题原因"
              value={reason}
              onChange={(v) => {
                setReason(v);
                setOffset(0);
                setSelected(new Set());
              }}
              options={[
                { value: "", label: "全部原因" },
                ...[...new Set([reason, ...reasons])]
                  .filter(Boolean)
                  .map((value) => ({
                    value,
                    label: `${problemPhrase(value) ?? "其他问题"} · ${groups.find((g) => g.reason === value)?.count ?? 0}`,
                  })),
              ]}
            />
            {/* The count the page header carried before it became a tab of 任务. */}
            <span className="archive-count" role="status">
              共 {Number(query.data?.total_count ?? 0)} 项
            </span>
            {focus ? (
              <FocusNote
                id={focus}
                onClear={() => {
                  setOffset(0);
                  setSelected(new Set());
                }}
              />
            ) : null}
            {selected.size ? (
              <>
                <Button
                  isDisabled={action.isPending}
                  onPress={() =>
                    void resolve([...selected], "redo").catch(() => {})
                  }
                >
                  重做 {selected.size.toLocaleString()} 项
                </Button>
                <Button
                  variant="text"
                  isDisabled={action.isPending}
                  confirm={{
                    title: `忽略 ${selected.size.toLocaleString()} 项？`,
                    description: "所选条目将移出清单，缺少的内容不会补全。",
                    confirmLabel: "忽略",
                  }}
                  onPress={() =>
                    void resolve([...selected], "acknowledge").catch(() => {})
                  }
                >
                  忽略 {selected.size.toLocaleString()} 项
                </Button>
              </>
            ) : null}
          </div>
          {selected.size ? (
            <UsageEstimate
              request={{
                kind: "archive-issues",
                request: { issue_ids: [...selected] },
              }}
            />
          ) : null}
          <div className="archive-issues" aria-label="需处理的问题列表">
            {byReason.map(([group, items]) => (
              <section key={group} className="archive-group">
                <GroupHead title={group} items={items} />
                {items.map((issue) => {
                  const key = String(issue.issue_id),
                    id = String(issue.literature_id);
                  return (
                    <IssueRow
                      key={key}
                      issue={issue}
                      stepName={stepName(String(issue.step))}
                      selected={selected.has(key)}
                      onSelect={(checked) =>
                        setSelected((prior) => {
                          const next = new Set(prior);
                          if (checked) next.add(key);
                          else next.delete(key);
                          return next;
                        })
                      }
                      editing={editing === id}
                      pending={action.isPending}
                      onEdit={() => setEditing(editing === id ? null : id)}
                      onRedo={() => void resolve([key], "redo").catch(() => {})}
                      onIgnore={() =>
                        void resolve([key], "acknowledge").catch(() => {})
                      }
                    />
                  );
                })}
              </section>
            ))}
            {!issues.length ? (
              <p className="archive-empty">此原因下无待处理的问题。</p>
            ) : null}
          </div>
          {paging ? (
            <div className="form-actions archive-paging">
              <Button
                variant="text"
                isDisabled={offset === 0}
                onPress={() => {
                  setOffset(Math.max(0, offset - 50));
                  setSelected(new Set());
                }}
              >
                上一页
              </Button>
              <Button
                variant="text"
                isDisabled={query.data?.next_offset == null}
                onPress={() => {
                  setOffset(Number(query.data?.next_offset));
                  setSelected(new Set());
                }}
              >
                下一页
              </Button>
            </div>
          ) : null}
        </>
      )}
      <Disclosure title={archiveStrings.stats}>
        {stats.error ? (
          <ErrorNotice message={errorMessage(stats.error)} />
        ) : stats.data ? (
          <>
            <table className="archive-table">
              <caption>各步骤实际执行用量</caption>
              <thead>
                <tr>
                  <th>步骤</th>
                  <th>执行次数</th>
                  <th>耗时</th>
                  <th>模型调用</th>
                  <th>输入 / 输出 token</th>
                </tr>
              </thead>
              <tbody>
                {rows(stats.data, "steps").map((s) => (
                  <tr key={String(s.step)}>
                    <th>
                      {archiveStrings.steps[
                        String(s.step) as keyof typeof archiveStrings.steps
                      ] ?? String(s.step)}
                    </th>
                    <td>{Number(s.executions)}</td>
                    <td>{(Number(s.elapsed_ms) / 1000).toFixed(1)} 秒</td>
                    <td>{Number(s.calls)}</td>
                    <td>
                      {Number(s.input_tokens).toLocaleString()} /{" "}
                      {Number(s.output_tokens).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows(stats.data, "parsing").map((p, i) => (
              <p key={i}>
                解析方式 {String(p.profile)} · {Number(p.pages)} 页 ·{" "}
                {(Number(p.elapsed_ms) / 1000).toFixed(1)} 秒 ·{" "}
                {Number(p.executions)} 次
              </p>
            ))}
          </>
        ) : (
          <Skeleton label="正在读取解析全文的统计" />
        )}
      </Disclosure>
    </TaskPage>
  );
}
/** One paper's issues (2-B6): its title, and “显示全部” back to the whole list. */
function FocusNote({ id, onClear }: { id: string; onClear: () => void }) {
  return (
    <span className="archive-focus">
      <span>
        仅《
        <PaperName id={id} />》
      </span>
      <Button
        variant="text"
        size="compact"
        onPress={() => {
          navigate({ focusLiterature: null });
          onClear();
        }}
      >
        显示全部
      </Button>
    </span>
  );
}
/**
 * A group's title and count, and “更多” at its end: design core rule 8, the
 * raw reason codes and the issues' ids only through “复制诊断信息” (2-B30).
 */
function GroupHead({
  title,
  items,
}: {
  title: string;
  items: readonly Record<string, unknown>[];
}) {
  const copy = useCopyDiagnostics();
  return (
    <header>
      <h2>
        {title}
        <span>{items.length}</span>
      </h2>
      <Menu
        label="更多"
        iconOnly
        items={[
          {
            id: "diagnostics",
            label: "复制诊断信息",
            onAction: () =>
              void copy(
                [
                  `reason: ${[...new Set(items.map((i) => String(i.reason)))].join(", ")}`,
                  ...items.map(
                    (i) =>
                      `issue: ${String(i.issue_id)} · literature_id ${String(i.literature_id)} · step ${String(i.step)}`,
                  ),
                ].join("\n"),
              ),
          },
        ]}
      />
    </header>
  );
}
/** A step's name; the translation and alignment into one language as theirs. */
export function archiveStepName(step: string): string {
  const base = step.replace(/^(translate|align)-.+$/u, "$1");
  return (
    archiveStrings.steps[base as keyof typeof archiveStrings.steps] ?? step
  );
}
/**
 * The step that went wrong, the steps skipped because of it (“连带跳过：…”,
 * only when there are some), and whether the paper reads: page specs “需处
 * 理” asks only 是否影响阅读, and a bibliography or tags left unfinished
 * says “影响整理完成” instead; technical 04 §6.8 says a failed step skips
 * only the steps that depend on it.
 */
function issueHint(issue: Record<string, unknown>, stepName: string) {
  const skipped = Array.isArray(issue.skipped_steps)
    ? issue.skipped_steps.map((step) => archiveStepName(String(step)))
    : [];
  const steps = `问题步骤：${stepName}${skipped.length ? `；连带跳过：${skipped.join("、")}` : ""}`;
  // Technical 04 §9.3: a translation problem never holds the full text back.
  const translation = translationIssueHint(String(issue.reason));
  // An unfinished bibliography or tags leave the paper readable; only its
  // arrangement is not complete (2-B3).
  const reading =
    issue.part === "supplementary"
      ? "补充材料的问题，不影响正文"
      : issue.affects_readiness !== false
        ? issue.step === "metadata" || issue.step === "tags"
          ? "影响整理完成"
          : "影响阅读"
        : translation
          ? `不影响阅读。${translation}`
          : "不影响阅读";
  return { steps, reading };
}
/**
 * One issue as a row: the paper, the step that went wrong and those skipped
 * because of it, and whether it can be read; 重做 and 忽略 on the row. What must be
 * fixed first (an incomplete bibliography, the tags) is edited below the
 * row, then redone. The raw code stays in the technical details.
 */
function IssueRow({
  issue,
  stepName,
  selected,
  onSelect,
  editing,
  pending,
  onEdit,
  onRedo,
  onIgnore,
}: {
  issue: Record<string, unknown>;
  stepName: string;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  editing: boolean;
  pending: boolean;
  onEdit: () => void;
  onRedo: () => void;
  onIgnore: () => void;
}) {
  const id = String(issue.literature_id),
    step = String(issue.step);
  const hint = issueHint(issue, stepName);
  // The text steps can be looked at and fixed in the editor first.
  const textStep = ["arrange", "proofread", "render"].includes(step);
  return (
    <article className="archive-issue" data-selected={selected || undefined}>
      <Checkbox
        aria-label="选择此问题"
        isSelected={selected}
        onChange={onSelect}
      />
      <div className="archive-issue-text">
        <h3>
          <PaperName id={id} />
        </h3>
        <p className="archive-issue-steps">{hint.steps}</p>
        <p className="ui-description">{hint.reading}</p>
      </div>
      <div className="archive-issue-actions">
        {step === "metadata" || step === "tags" ? (
          <Button size="compact" variant="text" onPress={onEdit}>
            {step === "metadata" ? "补全书目" : "编辑文献标签"}
          </Button>
        ) : null}
        <Button size="compact" isDisabled={pending} onPress={onRedo}>
          重做
        </Button>
        <Button
          size="compact"
          variant="text"
          isDisabled={pending}
          onPress={onIgnore}
        >
          忽略
        </Button>
        {textStep ? (
          <Menu
            label="其他操作"
            iconOnly
            items={[
              {
                id: "edit",
                label: "查看并修正",
                onAction: () =>
                  navigate({
                    view: "lib",
                    literature: id,
                    reader: "edit",
                    asset: String(issue.asset_id),
                  }),
              },
            ]}
          />
        ) : null}
      </div>
      {editing ? (
        <div className="archive-issue-editor">
          {step === "tags" ? (
            <Assignment id={id} />
          ) : (
            <MetadataFields id={id} />
          )}
        </div>
      ) : null}
    </article>
  );
}
