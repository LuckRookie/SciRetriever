import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Button as AriaButton,
  Header,
  Menu as AriaMenu,
  MenuItem,
  MenuSection,
  MenuTrigger as AriaMenuTrigger,
  Popover as AriaPopover,
  Text,
} from "react-aria-components";
import {
  Reveal,
  usePresence,
  type PresenceState,
} from "../motion/templates.js";
import { errorMessage } from "../strings.js";
import { Icon } from "./icons.js";

/**
 * The two things a settings page is made of (design core “组件外观”: 设置行,
 * 展开列表): setting rows, a name on the left and the value or its control
 * on the right; and expandable lists, one object a row, its editor opening
 * under it, the last row “＋ 添加……”. Rows of one section sit in one soft
 * block (`Rows`).
 */

/** A titled part of a settings page; at most one aside on the title's right. */
export function RowSection({
  title,
  aside,
  children,
  label,
}: {
  title: string;
  /** A count, a reset date, or one quiet action (刷新). Never a sentence of help. */
  aside?: ReactNode;
  children: ReactNode;
  /** Names the region when the title alone is ambiguous. */
  label?: string;
}) {
  const heading = useId();
  return (
    <section
      className="ui-row-section"
      {...(label ? { "aria-label": label } : { "aria-labelledby": heading })}
    >
      <header>
        <h2 id={heading}>{title}</h2>
        {aside ? <span className="ui-row-section-aside">{aside}</span> : null}
      </header>
      {children}
    </section>
  );
}

/** One soft block holding a section's rows. */
export function Rows({
  children,
  label,
  className,
}: {
  children: ReactNode;
  /** Names the list for assistive tools (“Agent 钥匙”, “成员”). */
  label?: string;
  className?: string;
}) {
  return (
    <div
      className={className ? `ui-rows ${className}` : "ui-rows"}
      {...(label ? { role: "group", "aria-label": label } : {})}
    >
      {children}
    </div>
  );
}

/** A row's place in its list: a hairline above it, and its 增删 fold. */
function Item({
  presence,
  open,
  children,
  data,
}: {
  presence?: PresenceState | undefined;
  open?: boolean;
  children: ReactNode;
  data?: string | undefined;
}) {
  const element = useRef<HTMLDivElement>(null);
  const phase = usePresence(presence, element);
  return (
    <div
      ref={element}
      className="ui-item"
      data-presence={phase}
      data-open={open || undefined}
      // An opened row is an operation under way: “进行中” gives way to it.
      data-progress-avoid={open ? "" : undefined}
      data-item={data}
    >
      <div className="ui-item-clip">{children}</div>
    </div>
  );
}

/** Shown beside a value for a moment after it saved, then gone. */
export type SaveState = "idle" | "saving" | "saved";
function SaveNote({ state }: { state: SaveState }) {
  return (
    <span className="ui-save-note" data-state={state} aria-live="polite">
      {state === "saving" ? "保存中…" : state === "saved" ? "已保存" : ""}
    </span>
  );
}
/**
 * Saving a menu, switch or number the moment it changes (page specs “设置 →
 * 保存”): “已保存” beside the value for a moment; on failure the value goes
 * back (the caller's `revert`) and the row says why.
 */
export function useRowSave() {
  const [state, setState] = useState<SaveState>("idle"),
    [error, setError] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const run = async (
    action: () => Promise<unknown>,
    revert?: () => void,
  ): Promise<boolean> => {
    window.clearTimeout(timer.current);
    setError("");
    setState("saving");
    try {
      await action();
      setState("saved");
      timer.current = window.setTimeout(() => setState("idle"), 1600);
      return true;
    } catch (cause) {
      revert?.();
      setState("idle");
      setError(errorMessage(cause));
      return false;
    }
  };
  return { state, error, run, setError };
}

interface RowShared {
  /** The row's name, on the left (500). */
  name: ReactNode;
  /** A plain-text name for assistive tools when `name` is not text. */
  label?: string;
  /** The current value, or a control, on the right. */
  children?: ReactNode;
  save?: SaveState;
  error?: string | undefined;
  presence?: PresenceState | undefined;
  /** A quieter, regular-weight name: a record rather than a setting. */
  plain?: boolean;
  /** Marks the row for tests and styles (`data-item`). */
  item?: string;
  /** The value under the name, across the row (the theme cards). */
  stack?: boolean;
}
const textOf = (name: ReactNode, label?: string) =>
  label ?? (typeof name === "string" ? name : "");

function RowContent({
  name,
  children,
  save = "idle",
  error,
  mark,
}: Pick<RowShared, "name" | "children" | "save" | "error"> & {
  mark?: ReactNode;
}) {
  return (
    <>
      <span className="ui-row-name">{name}</span>
      <span className="ui-row-value">
        <SaveNote state={save} />
        {children}
      </span>
      {mark}
      {error ? (
        <span className="ui-row-error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}

/** A setting row: a name and its value or control. Read-only values are plain text. */
export function Row(props: RowShared) {
  return (
    <Item presence={props.presence} data={props.item}>
      <div
        className="ui-row"
        data-plain={props.plain || undefined}
        data-stack={props.stack || undefined}
      >
        <RowContent {...props} />
      </div>
    </Item>
  );
}

/**
 * A row of an expandable list (or a setting edited in a small form): the
 * whole row opens its editor under it and closes it again; › turns with
 * it. Controls inside the value (a switch, 退出) stay their own.
 */
export function ExpandRow({
  open,
  onOpenChange,
  body,
  add = false,
  disabled = false,
  title,
  ...props
}: RowShared & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What opens under the row. */
  body: ReactNode;
  /** The list's last row, “＋ 添加……”. */
  add?: boolean;
  disabled?: boolean;
  /** On hover, what the row had no room for. */
  title?: string;
}) {
  const panel = useId();
  return (
    <Item presence={props.presence} open={open} data={props.item}>
      <div
        className="ui-row"
        data-press=""
        data-add={add || undefined}
        data-plain={props.plain || undefined}
        data-disabled={disabled || undefined}
      >
        <button
          type="button"
          className="ui-row-hit"
          aria-label={textOf(props.name, props.label)}
          title={title}
          aria-expanded={open}
          aria-controls={panel}
          disabled={disabled}
          onClick={() => onOpenChange(!open)}
        />
        {add ? (
          <span className="ui-row-name">
            <span className="ui-row-plus" aria-hidden="true">
              ＋
            </span>
            {props.name}
          </span>
        ) : (
          <RowContent
            {...props}
            mark={
              <span className="ui-row-mark" data-turn="" aria-hidden="true">
                <Icon name="chevron" />
              </span>
            }
          />
        )}
      </div>
      <Reveal open={open} id={panel}>
        {body}
      </Reveal>
    </Item>
  );
}

/**
 * A long list opened under its line (a row, or a line in “进行中”): lines
 * in groups a quiet title may head, then one quiet sentence; past its
 * height it scrolls inside.
 */
export function FoldList({
  groups,
  foot,
  label,
}: {
  groups: readonly {
    readonly title: string | null;
    readonly lines: readonly string[];
  }[];
  foot?: string;
  label?: string;
}) {
  return (
    <div
      className="ui-fold-list"
      {...(label ? { role: "group", "aria-label": label } : {})}
    >
      {groups.map((group, index) => (
        <div key={group.title ?? `group-${index}`}>
          {group.title ? (
            <p className="ui-fold-list-title">{group.title}</p>
          ) : null}
          <ul>
            {group.lines.map((line, at) => (
              <li key={`${line}:${at}`}>{line}</li>
            ))}
          </ul>
        </div>
      ))}
      {foot ? <p className="ui-fold-list-foot">{foot}</p> : null}
    </div>
  );
}
/**
 * One line that opens what is under it (展开), outside a block of rows: the
 * line is the button, › turns with it.
 */
export function FoldLine({
  summary,
  children,
}: {
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="ui-fold-line">
      <button
        type="button"
        className="ui-fold-line-hit"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
      >
        <span>{summary}</span>
        <span className="ui-fold-line-mark" data-turn="" aria-hidden="true">
          <Icon name="chevron" />
        </span>
      </button>
      <Reveal open={open} id={panel}>
        {children}
      </Reveal>
    </div>
  );
}

export interface RowOption {
  id: string;
  label: string;
  /** Right of the label, quiet: what this choice is, or why it cannot be had. */
  detail?: string;
  disabled?: boolean;
  /** Starts a group: its title, and what the group is on the title's right. */
  group?: { title: string; note?: string };
}
/**
 * A setting whose value is one of a few: the whole row opens a menu from
 * its right (浮层); choosing saves at once.
 */
export function MenuRow({
  options,
  selected,
  onSelect,
  isDisabled = false,
  ...props
}: RowShared & {
  options: readonly RowOption[];
  selected: string;
  onSelect: (id: string) => void;
  isDisabled?: boolean;
}) {
  const name = textOf(props.name, props.label);
  // Options grouped as the menu shows them; a group without a title first.
  const groups: { title?: RowOption["group"]; items: RowOption[] }[] = [];
  for (const option of options)
    if (option.group || !groups.length)
      groups.push({ title: option.group, items: [option] });
    else groups[groups.length - 1]!.items.push(option);
  const item = (option: RowOption) => (
    <MenuItem
      key={option.id}
      id={option.id}
      className="ui-menu-item ui-row-option"
      textValue={option.label}
    >
      <span className="ui-row-option-check" aria-hidden="true">
        <Icon name="check" />
      </span>
      <Text slot="label">{option.label}</Text>
      {option.detail ? (
        <Text slot="description" className="ui-row-option-detail">
          {option.detail}
        </Text>
      ) : null}
    </MenuItem>
  );
  return (
    <Item presence={props.presence} data={props.item}>
      <div
        className="ui-row"
        data-press=""
        data-disabled={isDisabled || undefined}
      >
        <AriaMenuTrigger>
          <AriaButton
            className="ui-row-hit"
            aria-label={name}
            isDisabled={isDisabled}
          />
          <AriaPopover
            className="ui-popover ui-row-menu"
            placement="bottom end"
            offset={4}
          >
            <AriaMenu
              className="ui-menu"
              aria-label={name}
              selectionMode="single"
              selectedKeys={[selected]}
              disabledKeys={options.filter((o) => o.disabled).map((o) => o.id)}
              onAction={(key) => {
                if (String(key) !== selected) onSelect(String(key));
              }}
            >
              {groups.map((group, index) =>
                group.title ? (
                  <MenuSection
                    key={`${group.title.title}-${index}`}
                    className="ui-menu-section"
                  >
                    <Header
                      className="ui-menu-heading ui-row-menu-heading"
                      data-divider={index > 0 || undefined}
                    >
                      <span>{group.title.title}</span>
                      {group.title.note ? (
                        <span>{group.title.note}</span>
                      ) : null}
                    </Header>
                    {group.items.map(item)}
                  </MenuSection>
                ) : (
                  <MenuSection key={`plain-${index}`}>
                    {group.items.map(item)}
                  </MenuSection>
                ),
              )}
            </AriaMenu>
          </AriaPopover>
        </AriaMenuTrigger>
        <RowContent
          {...props}
          mark={
            <span className="ui-row-mark" aria-hidden="true">
              <Icon name="chevron" />
            </span>
          }
        />
      </div>
    </Item>
  );
}

/**
 * The editor that opens under a row (page specs “设置 → 保存”): labels in a
 * 112 px column, controls on the right; destructive actions bottom left,
 * 测试 and 保存 bottom right.
 */
export function RowForm({
  children,
  start,
  end,
  label,
}: {
  children?: ReactNode;
  start?: ReactNode;
  end?: ReactNode;
  label?: string;
}) {
  return (
    <div
      className="ui-row-form"
      {...(label ? { role: "group", "aria-label": label } : {})}
    >
      {children}
      {start || end ? (
        <div className="ui-row-form-actions">
          <span className="ui-row-form-start">{start}</span>
          <span className="ui-row-form-end">{end}</span>
        </div>
      ) : null}
    </div>
  );
}
/** One line of a row's editor: its label and its control or value. */
export function FormLine({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <>
      <span className="ui-row-form-label" aria-hidden="true">
        {label}
      </span>
      <div className="ui-row-form-control">{children}</div>
    </>
  );
}
/** A sentence or a result inside a row's editor, across both columns. */
export function FormNote({
  children,
  tone,
  role,
}: {
  children: ReactNode;
  tone?: "problem" | "done" | undefined;
  role?: "status" | "alert" | undefined;
}) {
  return (
    <p className="ui-row-form-note" data-tone={tone} role={role}>
      {children}
    </p>
  );
}
