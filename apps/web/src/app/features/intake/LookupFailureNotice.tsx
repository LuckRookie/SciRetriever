import { ErrorNotice } from "../../components/index.js";
import { LookupFailure } from "../../data/intake-lookup.js";
import { errorMessage } from "../../strings.js";

/**
 * A failed “指定文献” handing, said the same wherever it was asked (the page
 * “添加文献”, the library's 找 ball): the input is kept either way;
 * when the batch's outcome could not be read back, the batch records are
 * to be looked at before trying again, since another try makes another
 * batch.
 */
export function LookupFailureNotice({
  error,
  someIn = false,
}: {
  error: unknown;
  /** Several batches: the first went in, only the rest is still in the box. */
  someIn?: boolean;
}) {
  return (
    <ErrorNotice
      message={errorMessage(
        error instanceof LookupFailure ? error.error : error,
      )}
      retained={
        error instanceof LookupFailure && error.library === "unconfirmed"
          ? "输入内容已保留；本次查找的结果未能确认，请在批次记录中查看后再重新查找。"
          : someIn
            ? "部分文献已加入，见最近添加；其余行已保留，可重新加入。"
            : "输入内容已保留，修改后可重新查找；文献库未变化。"
      }
    />
  );
}
