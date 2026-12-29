import { useEffect, useState, type ReactNode } from "react";
import type { TaskBrowserStep } from "@sciretriever/contracts";
import { useFrame } from "../../data/task-page.js";
import { shortAddress, type WordedAction } from "../browser/action-text.js";
import { PictureFrame } from "../browser/PictureFrame.js";

/** The picture's own address while it shows, given back after. */
function useObjectUrl(blob: Blob | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return setUrl(null);
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return url;
}

/**
 * What the Agent saw when it decided on a step, with a ring where it pressed
 * (page specs “任务详情 · 画面”).
 */
export function StepPicture({
  step,
  foot,
}: {
  step: WordedAction<TaskBrowserStep>;
  foot: ReactNode;
}) {
  const { action, frame_url } = step.source;
  const frame = useFrame(frame_url),
    url = useObjectUrl(frame.data);
  const { point, viewport } = action;
  const status = !frame_url
    ? "这一步没有截图"
    : frame.isError
      ? "截图无法读取，可能已过期清理"
      : null;
  return (
    <div className="step-picture">
      <PictureFrame address={step.address ? shortAddress(step.address) : null}>
        <div
          className="step-picture-frame"
          style={
            viewport
              ? { aspectRatio: `${viewport.width} / ${viewport.height}` }
              : url
                ? undefined
                : { aspectRatio: "16 / 10" }
          }
        >
          {status ? <p role="status">{status}</p> : null}
          {url ? <img src={url} alt={`${step.text}时的网页`} /> : null}
          {url && point && viewport ? (
            <span
              className="step-picture-ring"
              data-side={point.x / viewport.width > 0.6 ? "left" : undefined}
              style={{
                left: `${(point.x / viewport.width) * 100}%`,
                top: `${(point.y / viewport.height) * 100}%`,
              }}
            >
              <b>{step.text}</b>
            </span>
          ) : null}
        </div>
      </PictureFrame>
      <div className="browser-line">{foot}</div>
    </div>
  );
}
