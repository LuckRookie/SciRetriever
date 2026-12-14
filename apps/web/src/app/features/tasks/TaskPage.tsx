import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Icon, IconButton, PageHeader, Tabs } from "../../components/index.js";
import {
  accountUsage,
  openQuotaWarnings,
  QUOTA_LABELS,
  quotaWarningKey,
  useAccount,
} from "../../data/accounts.js";
import { preferences } from "../../data/preferences.js";
import { useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { navigate } from "../../data/url.js";
import { runningTaskCount } from "../../data/tasks.js";
import { useOpenBatches } from "../../data/intake-batches.js";
import { runningBatchCount } from "../../data/intake-progress.js";
import "./tasks.css";

/**
 * Running tasks and open batches but a stopped sending (page specs “任务与
 * Agent 会话”). Shares the shell's activity and batch queries, so this adds
 * no extra polling; here the batches are read at the tasks' pace.
 */
export function useActiveTaskCount() {
  const api = useApi();
  const tasks = useQuery({
    queryKey: ["tasks", "activity"],
    queryFn: ({ signal }) =>
      api.read("/api/tasks?limit=100&status_group=active", signal),
    enabled: api.kind === "workspace",
    refetchInterval: (query) => pacedInterval(query, 5000),
  });
  const batches = useOpenBatches(5000);
  return (
    runningTaskCount(tasks.data) + runningBatchCount(batches.data?.items ?? [])
  );
}

/**
 * The task page's tabs (page specs “整体信息架构”). Each is its own `view`,
 * so the old addresses `view=archive`, `view=web` and `view=agent` open their
 * tab, and every switch is a history entry the back button returns through.
 */
export const TASK_TABS = [
  { id: "task", label: "全部任务" },
  { id: "archive", label: "解析待补" },
  { id: "dups", label: "疑似重复" },
  { id: "web", label: "浏览器" },
  { id: "agent", label: "Agent 会话" },
  { id: "stats", label: "来源统计" },
] as const;
export type TaskTab = (typeof TASK_TABS)[number]["id"];
export const taskTabs: readonly string[] = TASK_TABS.map((tab) => tab.id);

/**
 * 本月某类额度已用 80% (page specs “任务与 Agent 会话”; technical 10, 11.5):
 * one line a kind at the top of the task page, until closed; closed, it
 * stays closed for the month for this account on this browser, and 已用完
 * still shows after 已用 80% was closed (see `quotaWarningKey`).
 */
function QuotaWarnings() {
  const api = useApi();
  const account = useAccount().data;
  const usage = useQuery({
    queryKey: ["account", "usage"],
    queryFn: ({ signal }) => accountUsage(api, signal),
    enabled: !!account,
    refetchInterval: (query) => pacedInterval(query, 30_000),
  });
  const [, redraw] = useState(0);
  const owner = account?.id ?? "";
  const rows = openQuotaWarnings(
    usage.data,
    owner,
    (key) => preferences.read(key) === "1",
  );
  if (!rows.length || !usage.data) return null;
  const month = usage.data.month;
  return (
    <div className="task-quota-warnings">
      {rows.map((row) => (
        <p
          key={row.category}
          className="task-quota-warning"
          data-category={row.category}
          role="status"
        >
          <span>
            {row.category === "agents"
              ? `本月 ${QUOTA_LABELS.agents} 额度`
              : `本月${QUOTA_LABELS.parsing}额度`}
            {row.exhausted ? "已用完" : "已用 80%"}
          </span>
          <IconButton
            size="inline"
            variant="text"
            aria-label="关闭这条提示"
            icon={<Icon name="close" />}
            onPress={() => {
              preferences.write(quotaWarningKey(owner, month, row), "1");
              redraw((n) => n + 1);
            }}
          />
        </p>
      ))}
    </div>
  );
}

/**
 * “任务” with its running count, the five tabs and the current tab's content
 * as their panel; the tabs' content is what each page showed on its own.
 */
export function TaskPage({
  tab,
  className,
  action,
  panel,
  children,
}: {
  tab: TaskTab;
  className: string;
  /** The tab's own action, such as “刷新任务”, at the header's right. */
  action?: ReactNode;
  /** Marks the section while the task detail panel is open. */
  panel?: "open";
  children: ReactNode;
}) {
  const running = useActiveTaskCount();
  return (
    <section className={`task-page ${className}`} data-panel={panel}>
      <PageHeader
        title="任务"
        count={running ? `${running} 个进行中` : undefined}
        action={action}
      />
      <QuotaWarnings />
      <Tabs
        label="任务视图"
        value={tab}
        onChange={(next) =>
          navigate(
            { view: next, literature: null, session: null, article: null },
            { clearSource: true },
          )
        }
        items={TASK_TABS}
      >
        {children}
      </Tabs>
    </section>
  );
}
