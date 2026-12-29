import { useRef, type MouseEvent, type ReactNode } from "react";

/**
 * Work that was done or is under way, a line each: what it is called, what
 * came of it, who started it, when, and what can be done with it (page specs
 * “任务”, “添加文献 · 最近添加”). It knows nothing of tasks or imports: the
 * page gives the words. As wide as the list is: five columns with room for
 * them, their left edges the same down the list; else two lines, three on a
 * phone.
 */
export function OutcomeList({
  label,
  labelledBy,
  children,
}: {
  label?: string;
  labelledBy?: string;
  children: ReactNode;
}) {
  return (
    <ol
      className="ui-outcomes"
      {...(labelledBy
        ? { "aria-labelledby": labelledBy }
        : label
          ? { "aria-label": label }
          : {})}
    >
      {children}
    </ol>
  );
}

interface OutcomeRowProps {
  /** The name; what is too long for its line ends in “…”. */
  name: ReactNode;
  /** The whole name in plain text, for the pointer and assistive tools. */
  label: string;
  /** The name is a paper's title: set as titles are. */
  literature?: boolean;
  /** Always seen after the name (“等 12 篇”). */
  tail?: string | undefined;
  /** Quiet, after both (“到「自由能预测」”, “2016–2026”). */
  note?: string | undefined;
  /** The name opens it: its address, for a tab of its own, and here. */
  href: string;
  onOpen: () => void;
  /** What came of it, or the step it is at; parts by `data-tone`. */
  result?: ReactNode;
  /** The part of the result that asks for a look, in the problem colour. */
  problem?: string | undefined;
  /** Quiet, after the result. */
  aside?: string | undefined;
  /** A line under the result, only from real counts. */
  progress?: { readonly done: number; readonly total: number } | null;
  /** Who started it. */
  by: string;
  /** When, or how long it has been under way. */
  at: string;
  /** The time in full. */
  atTitle?: string;
  /** Text buttons, only those that apply. */
  actions?: ReactNode;
  /** Just added here: on the soft ground. */
  fresh?: boolean;
  /** Marks the row for tests (`data-outcome`). */
  item?: string;
  /**
   * It opens beside the list: a press anywhere on the row does it, and the
   * row says whether it is the one open now. Left out where it opens a page.
   */
  current?: boolean | undefined;
}
export function OutcomeRow({
  name,
  label,
  literature = false,
  tail,
  note,
  href,
  onOpen,
  result,
  problem,
  aside,
  progress,
  by,
  at,
  atTitle,
  actions,
  fresh = false,
  item,
  current,
}: OutcomeRowProps) {
  const link = useRef<HTMLAnchorElement>(null);
  /** On the row beside its name and buttons; not the end of a selection. */
  const press = (event: MouseEvent<HTMLLIElement>) => {
    if (
      event.defaultPrevented ||
      (event.target as Element).closest("a, button") ||
      !event.currentTarget.contains(event.target as Node) ||
      !(getSelection()?.isCollapsed ?? true)
    )
      return;
    link.current?.focus({ preventScroll: true });
    onOpen();
  };
  return (
    <li
      className="ui-outcome"
      data-fresh={fresh || undefined}
      data-outcome={item}
      data-beside={current === undefined ? undefined : ""}
      data-current={current || undefined}
      {...(current === undefined ? {} : { onClick: press })}
    >
      <p className="ui-outcome-name">
        <a
          ref={link}
          href={href}
          aria-current={current || undefined}
          data-literature={literature || undefined}
          title={label}
          onClick={(event) => {
            // One for another tab or window is the browser's.
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            onOpen();
          }}
        >
          {name}
        </a>
        {tail ? <span className="ui-outcome-tail"> {tail}</span> : null}
        {note ? (
          <small className="ui-outcome-note" title={note}>
            {" "}
            {note}
          </small>
        ) : null}
      </p>
      <div className="ui-outcome-result">
        <p>
          {result}
          {result && problem ? " · " : null}
          {problem ? <em>{problem}</em> : null}
          {aside ? <small> {aside}</small> : null}
        </p>
        {progress && progress.total > 0 ? (
          <span
            className="ui-outcome-track"
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={Math.min(progress.done, progress.total)}
          >
            <i
              style={{
                width: `${Math.min(100, (progress.done / progress.total) * 100)}%`,
              }}
            />
          </span>
        ) : null}
      </div>
      <span className="ui-outcome-by">{by}</span>
      <span className="ui-outcome-at" title={atTitle}>
        {at}
      </span>
      <span className="ui-outcome-actions">{actions}</span>
    </li>
  );
}
