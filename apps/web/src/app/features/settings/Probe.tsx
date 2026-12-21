import { useMutation } from "@tanstack/react-query";
import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";
import { errorMessage, probeReason } from "../../strings.js";

const outcomes: Readonly<Record<string, string>> = {
  failed: "失败",
  blocked: "未执行",
  skipped: "已跳过",
  unavailable: "不可用",
};
/** What a connection test found, in a few words. */
function ProbeResult({ value }: { value: unknown }) {
  const result = record(value, "probe"),
    outcome = typeof result.outcome === "string" ? result.outcome : "",
    reason = typeof result.reason === "string" ? result.reason : "",
    remote =
      typeof result.remote_error_message === "string"
        ? result.remote_error_message
        : "";
  return (
    <span role="status" className="settings-test-result" data-outcome={outcome}>
      {outcome === "passed"
        ? result.egress === "proxy"
          ? "测试通过 · 经代理"
          : "测试通过"
        : `${outcomes[outcome] ?? outcome}${reason ? `：${probeReason(reason)}` : ""}${remote ? `服务商原话：${remote}` : ""}`}
    </span>
  );
}

/**
 * 测试连接 with the saved configuration and keys (it may spend the model's
 * quota, so it asks first); the result beside the button.
 */
export function Probe({
  owner,
  target = null,
  image = false,
  label = "测试连接",
  name,
  onDone,
}: {
  owner: string;
  target?: string | null;
  image?: boolean;
  label?: string;
  /** What is tested, for the button's accessible name. */
  name?: string;
  /** After a test finished: the page reads the kept result again. */
  onDone?: () => void;
}) {
  const api = useApi();
  const probe = useMutation({
    mutationFn: () =>
      api.request("/api/configuration/probe", { owner, target, image }),
    onSettled: () => onDone?.(),
  });
  return (
    <span className="configuration-probe">
      {probe.isError ? (
        <span
          role="alert"
          className="settings-test-result"
          data-outcome="failed"
        >
          测试未完成：{errorMessage(probe.error)}
        </span>
      ) : probe.data ? (
        <ProbeResult value={probe.data.result} />
      ) : null}
      <Button
        variant="process"
        aria-label={`测试 ${name ?? target ?? (owner === "parse" ? "解析服务" : "浏览器模型")}`}
        confirm={{
          title: "测试连接",
          description:
            "会使用当前已保存的配置和凭据访问外部服务，可能消耗模型额度。尚未保存的改动不会参与测试。",
          confirmLabel: "测试",
        }}
        isPending={probe.isPending}
        onPress={() => probe.mutate()}
      >
        {label}
      </Button>
    </span>
  );
}
