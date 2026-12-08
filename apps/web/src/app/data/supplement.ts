import type { ApiClient } from "./api.js";
import { openPaperAction } from "./progress-tasks.js";
import type { ProgressAction } from "./progress.js";
import { navigate } from "./url.js";

/** What became of a supplemented PDF, in words; `attached` when kept as an attachment. */
export interface SupplementOutcome {
  text: string;
  attached: boolean;
}
/**
 * 补充 PDF (product interface 2.4.2): the file goes through intake into the
 * day's “补充文件” batch, the bytes streamed; the paper's primary PDF is
 * never replaced (ADR 0080 §4; page specs “按材料打开”): the same bytes are
 * not kept twice, different ones are kept as an attachment.
 */
export async function supplementPdf(
  api: ApiClient,
  literatureId: string,
  file: File,
  signal?: AbortSignal,
): Promise<SupplementOutcome> {
  if (file.size < 1) throw new Error("请选择一个非空的 PDF。");
  const result = await api.send(
    `/api/v1/intake/literatures/${encodeURIComponent(literatureId)}/pdf`,
    file,
    signal,
    { "X-Sciretriever-File-Name": encodeURIComponent(file.name) },
  );
  const answer =
    result.file && typeof result.file === "object"
      ? (result.file as { status?: unknown })
      : null;
  switch (answer?.status) {
    case "existing":
      return { text: "与主 PDF 相同，未重复保存", attached: false };
    case "attached":
      return { text: "与主 PDF 不同，已作为附件保存", attached: true };
    // A service from before ADR 0080.
    case "conflict":
      return { text: "本文献已有另一份 PDF，未替换。", attached: false };
    default:
      return { text: "已补充 PDF", attached: false };
  }
}
/**
 * The way on from the result: “查看附件” (the paper on its attachments tab)
 * when it was kept as an attachment, otherwise “打开” on the PDF.
 */
export function supplementActions(
  literatureId: string,
  outcome: SupplementOutcome,
): ProgressAction[] {
  return outcome.attached
    ? [
        {
          label: "查看附件",
          run: () =>
            navigate(
              {
                literature: literatureId,
                reader: null,
                layer: null,
                side: "attachments",
              },
              { clearSource: true },
            ),
        },
      ]
    : [openPaperAction(literatureId, "打开", { reader: "pdf" })];
}
