import type { TextLevel } from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import { StepActions } from "../archive/StepActions.js";

/**
 * What can be done next for the paper's full text, ending “材料”
 * (reading-experience 3.4): 解析并翻译 where there is none, 校对全文 for
 * one nobody proofread; then “重新处理…”. Both open “解析全文”.
 */
export function ReaderNextStep({
  id,
  level,
  quiet,
  onStart,
}: {
  id: string;
  /** The full text's level, null without one; undefined with nothing left to do. */
  level: TextLevel | null | undefined;
  /** The page's primary action is elsewhere (on the sheet). */
  quiet: boolean;
  onStart: () => void;
}) {
  const draft = level === "draft";
  return (
    <>
      {level === undefined ? null : (
        <div className="reader-next-step">
          <p>
            {draft
              ? "全文未校对，可以阅读和翻译。校对后可修改文字、运行全部算子，并有概览与脉络。"
              : "解析后可阅读全文与译文。"}
          </p>
        </div>
      )}
      <div className="reader-action-group">
        {level === undefined ? null : (
          <Button
            variant={quiet ? "text" : draft ? "secondary" : "primary"}
            onPress={onStart}
          >
            {draft ? "校对全文" : "解析并翻译"}
          </Button>
        )}
        <StepActions id={id} />
      </div>
    </>
  );
}
