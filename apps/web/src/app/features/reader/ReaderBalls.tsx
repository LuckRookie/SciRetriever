import { useRef } from "react";
import { Ball } from "../../components/index.js";
import { readerProgressSlot } from "../../data/progress.js";
import {
  ballLabel,
  pressBall,
  togglePair,
  type BallPress,
  type BallState,
} from "./input/balls.js";

/**
 * One of the reader's floating balls (reading-experience 1.9, ADR 0071).
 * `names` are the pair it minds, the starting one first: 原 and 译, or 看
 * and 读.
 */
export interface ReaderBall {
  id: "read" | "translate" | "note";
  names: readonly [string, string];
  state: BallState;
  onChange(state: BallState): void;
  /** What the pair is, for the hint and assistive technology. */
  what: string;
  /** Why it cannot be pressed (no translation yet), or null. */
  disabled?: string | null | undefined;
  /** The pair: offered, or why not; absent where the ball has none. */
  pair?: { reason: string | null } | undefined;
  /** The keys that do the same, shown in the hint. */
  keys?: string;
  /** What is going on behind it (the translated pages being read), with a way to try again. */
  status?:
    | { text: string; action?: { label: string; run(): void } | undefined }
    | null
    | undefined;
}

function ReaderBallRow({ ball, order }: { ball: ReaderBall; order: number }) {
  const last = useRef<BallPress | null>(null);
  const canPair = !!ball.pair && ball.pair.reason === null;
  const label = ballLabel(ball.state, ball.names);
  return (
    <div className="reader-ball-row ball-row" data-ball={ball.id}>
      {ball.status ? (
        <span className="reader-ball-status" role="status" aria-live="polite">
          {ball.status.text}
          {ball.status.action ? (
            <button type="button" onClick={ball.status.action.run}>
              {ball.status.action.label}
            </button>
          ) : null}
        </span>
      ) : null}
      {ball.pair ? (
        <button
          type="button"
          className="reader-ball-pair ball-tag"
          disabled={!canPair || !!ball.disabled}
          title={ball.pair.reason ?? undefined}
          onClick={() => {
            last.current = null;
            ball.onChange(togglePair(ball.state));
          }}
        >
          {ball.state.paired ? "取消并排" : (ball.pair.reason ?? "并排")}
        </button>
      ) : null}
      <Ball
        className="reader-ball"
        order={order}
        // Split in two while the pair shows: “原 | 译”, “看 | 读”.
        face={ball.state.paired ? ball.names : label}
        inked={ball.state.side === "second"}
        data-paired={ball.state.paired ? "true" : undefined}
        aria-label={`${ball.what}：${ball.state.paired ? "并排显示" : `切换到${label}`}`}
        aria-disabled={ball.disabled ? true : undefined}
        title={
          ball.disabled ??
          `${ball.what}：单击切换，双击并排${ball.keys ? `（${ball.keys}）` : ""}`
        }
        onClick={(event) => {
          if (ball.disabled) return;
          const next = pressBall(
            ball.state,
            performance.now(),
            last.current,
            canPair,
          );
          last.current = next.press;
          // When the last press was, for tests that must not make a double click.
          event.currentTarget.dataset.pressed = String(
            Math.round(performance.now()),
          );
          ball.onChange(next.state);
        }}
      />
    </div>
  );
}

/** Hands the reader's chip place to “进行中”, and takes it back when it goes. */
const holdSlot = (element: HTMLDivElement | null) => {
  if (element) readerProgressSlot.set(element);
  else if (readerProgressSlot.get()?.isConnected === false)
    readerProgressSlot.set(null);
};

/**
 * The balls at the desk's lower right: 读 above 译; above them, right-aligned,
 * the place where “进行中” folds to its chip on the reader page.
 */
export function ReaderBalls({ balls }: { balls: readonly ReaderBall[] }) {
  if (!balls.length) return null;
  return (
    <div className="reader-balls">
      <div className="reader-progress-slot" ref={holdSlot} />
      <div
        className="reader-ball-rows"
        role="group"
        aria-label="PDF、全文与译文"
      >
        {balls.map((ball, order) => (
          <ReaderBallRow key={ball.id} ball={ball} order={order} />
        ))}
      </div>
    </div>
  );
}
