import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorNotice, Section, Switch } from "../../components/index.js";
import {
  readSharedViewSettings,
  writeSharedViewSettings,
} from "../../data/shared-view.js";
import { useApi } from "../../data/query.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import { AgentKeys } from "./AgentKeys.js";

/**
 * 共同视野 (page specs “设置 → Agent 与扩展”, last bullet; product
 * interface 4.6): one switch, on by default; what it lets an Agent read,
 * and when one last did.
 */
function SharedViewSetting() {
  const api = useApi(),
    queries = useQueryClient();
  const key = ["shared-view", "settings"];
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readSharedViewSettings(api, signal),
  });
  const change = useMutation({
    mutationFn: (enabled: boolean) => writeSharedViewSettings(api, enabled),
    onSuccess: (value) => queries.setQueryData(key, value),
  });
  const value = settings.data;
  const on = change.isPending ? change.variables : (value?.enabled ?? true);
  const read = value?.last_read_at;
  return (
    <Section title="共同视野">
      <div className="settings-shared-view">
        <Switch
          isSelected={on}
          isDisabled={!value || change.isPending}
          onChange={(next) => change.mutate(next)}
        >
          让 Agent 看到我正在看的内容
        </Switch>
        <p className="ui-description">
          {on
            ? "Agent 可读取当前打开的页面、所选文献、阅读位置与所选文字；仅限当前时刻，不留记录。"
            : "Agent 无法读取当前查看的内容；Agent 展示的内容仍显示在“进行中”。"}
        </p>
        <p className="ui-description">
          {read ? (
            <>
              最近一次被 Agent 读取：
              <span title={localTime(read)}>{shortTime(read)}</span>
            </>
          ) : value ? (
            "尚无 Agent 读取记录"
          ) : null}
        </p>
        {settings.isError || change.isError ? (
          <ErrorNotice message={errorMessage(settings.error ?? change.error)} />
        ) : null}
      </div>
    </Section>
  );
}

/**
 * “设置 → Agent 与扩展” (page specs; ADR 0077): 共同视野. A single-library
 * service connects an Agent through the sentence in the README and the key
 * file the library writes at startup; a service with accounts adds each
 * account's Agent 钥匙 (technical 10, 9), a member's as an administrator's.
 * The extension's package is on “找文献 → 网页”.
 */
export function AgentsAndExtension({
  accounts = false,
}: {
  accounts?: boolean;
}) {
  return (
    <>
      <SharedViewSetting />
      {accounts ? <AgentKeys /> : null}
    </>
  );
}
