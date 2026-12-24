import { useQuery } from "@tanstack/react-query";
import type { WorkbenchArticleSession } from "@sciretriever/contracts";
import { Badge, Icon } from "../../components/index.js";
import { readLiterature } from "../../data/library.js";
import { useApi } from "../../data/query.js";
import { statusLabels } from "../../strings.js";

export const phases: Readonly<Record<string, string>> = {
  queued: statusLabels.queued!,
  ready: "正在打开页面",
  deciding: "Agent 推理中",
  waiting: "等待页面或控制权",
  downloading: "下载中",
  validating: "正在校验文件",
  "candidate-ready": "等待入库",
  closing: "正在清理资源",
  closed: "已结束",
};
/** Publisher titles may carry inline markup such as <sub>; show it as text. */
export const plain = (text: string) =>
  text.replace(/<\/?(?:sub|sup|i|b|em|strong|span)\b[^>]*>/giu, "");
/**
 * Phase badge (rule 5): work in progress is grey with a ring, waiting is grey,
 * a paper taken in is green, a failed fetch is red.
 */
export function PhaseBadge({ session }: { session: WorkbenchArticleSession }) {
  if (session.phase === "closed")
    return session.outcome?.kind === "published" ? (
      <span className="browser-badge-icon">
        <Badge status="completed">
          <Icon name="check" />
          已入库
        </Badge>
      </span>
    ) : (
      <Badge status="failed">未获取</Badge>
    );
  if (session.phase === "queued")
    return <Badge status="metadata">{statusLabels.queued}</Badge>;
  return (
    <Badge status="running">{phases[session.phase] ?? session.phase}</Badge>
  );
}
/** Title from the session itself; older servers omit it, so read the literature. */
export function useSessionTitle(session: WorkbenchArticleSession) {
  const api = useApi();
  const detail = useQuery({
    queryKey: ["literature", session.article_id],
    queryFn: ({ signal }) => readLiterature(api, session.article_id, signal),
    enabled:
      !session.title &&
      (api.workspace.capabilities.library === true ||
        api.workspace.capabilities.query === true),
  });
  return plain(
    session.title ?? detail.data?.literature.metadata.title ?? "文献获取会话",
  );
}
