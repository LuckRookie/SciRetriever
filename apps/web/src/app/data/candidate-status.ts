import type {
  WorkbenchCandidate,
  WorkbenchView,
} from "@sciretriever/contracts";

/** Candidate wording follows verified publication and the actual operation terminal. */
export function candidateStatus(
  view: WorkbenchView,
  candidate: WorkbenchCandidate,
): string {
  if (candidate.publication) return "已发布到当前文献；文章身份未验证";
  if (view.mode !== "production")
    return candidate.disposition === "accepted"
      ? "文件检查已通过，文章身份未验证"
      : "候选文件已保存，文章身份待确认";
  const operation = view.operation_feedback;
  if (operation?.primary_pdf?.sha256 === candidate.sha256)
    return "已设为当前主 PDF；文章身份未验证";
  if (
    operation?.phase === "ended" ||
    ["failed", "cancelled", "finished"].includes(view.state)
  )
    return "操作已结束，候选文件未确认设为主 PDF；请查看最终报告";
  if (candidate.disposition === "accepted")
    return "候选文件检查已通过，文章身份未验证，待设为主 PDF";
  if (candidate.disposition === "rejected") return "候选文件未通过检查";
  return "已获取候选文件，文章身份待确认";
}
