import type { ApiClient } from "./api.js";

/**
 * 补充 PDF (product interface 2.4.2): the file goes through intake into the
 * day's “补充文件” batch, the bytes streamed with no size limit; the paper's
 * primary PDF is never replaced. Resolves to the result in words.
 */
export async function supplementPdf(
  api: ApiClient,
  literatureId: string,
  file: File,
  signal?: AbortSignal,
): Promise<string> {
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
  return answer?.status === "existing"
    ? "库里已有相同的 PDF，没有重复保存。"
    : answer?.status === "conflict"
      ? "这篇文献已有另一份 PDF，没有替换。"
      : "PDF 已上传，归入今天的“补充文件”批次；原有材料保留。";
}
