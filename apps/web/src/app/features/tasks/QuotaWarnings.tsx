import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Icon, IconButton } from "../../components/index.js";
import {
  accountUsage,
  openQuotaWarnings,
  QUOTA_LABELS,
  quotaWarningKey,
  useAccount,
} from "../../data/accounts.js";
import { pacedInterval } from "../../data/polling.js";
import { preferences } from "../../data/preferences.js";
import { useApi } from "../../data/query.js";

/**
 * 本月某类额度已用 80% (page specs “任务”; technical 10, 11.5):
 * one line a kind at the top of the task page, until closed; closed, it
 * stays closed for the month for this account on this browser, and 已用完
 * still shows after 已用 80% was closed (see `quotaWarningKey`).
 */
export function QuotaWarnings() {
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
