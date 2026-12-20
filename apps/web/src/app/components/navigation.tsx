import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { badgeTones, type BadgeStatus } from "./status.js";
import { statusLabels } from "../strings.js";
import {
  Button as AriaButton,
  Dialog,
  DialogTrigger,
  Disclosure as AriaDisclosure,
  DisclosurePanel,
  Heading,
  Header,
  Menu as AriaMenu,
  MenuItem,
  MenuSection,
  MenuTrigger as AriaMenuTrigger,
  SubmenuTrigger,
  Popover as AriaPopover,
  Tab,
  TabList,
  TabPanel,
  Tabs as AriaTabs,
  Text,
  ToggleButton,
  Tooltip as AriaTooltip,
  TooltipTrigger,
} from "react-aria-components";
import { AnimatedPanel } from "../motion/index.js";
import { useSlide } from "../motion/templates.js";
import { Icon } from "./icons.js";
import { Button, IconButton } from "./actions.js";
export interface TabItem {
  id: string;
  label: ReactNode;
  disabled?: boolean;
  /** Begins another group: a gap and a hairline before it (the reader's views). */
  gap?: boolean;
}
export interface TabsProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  items: readonly TabItem[];
  children?: ReactNode;
  /** Vertical tabs list sections down the side of a page, as in settings. */
  orientation?: "horizontal" | "vertical";
}
function TabNavigation({
  label,
  value,
  onChange,
  items,
  children,
  segmented,
  orientation = "horizontal",
}: TabsProps & { segmented: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  // 滑块: the indicator glides from the old tab when the selection changes.
  useSlide(root, ".ui-tab[data-selected] .ui-tab-indicator", value);
  return (
    <AriaTabs
      ref={root}
      className={segmented ? "ui-segmented" : "ui-tabs"}
      orientation={orientation}
      selectedKey={value}
      onSelectionChange={(key) => onChange(String(key))}
      disabledKeys={items
        .filter((item) => item.disabled)
        .map((item) => item.id)}
    >
      <TabList aria-label={label} className="ui-tab-list">
        {items.map((item) => (
          <Tab
            key={item.id}
            id={item.id}
            className="ui-tab"
            data-gap={item.gap ? "" : undefined}
          >
            {({ isSelected }) => (
              <>
                {isSelected ? <span className="ui-tab-indicator" /> : null}
                <span className="ui-tab-label">{item.label}</span>
              </>
            )}
          </Tab>
        ))}
      </TabList>
      {children ? (
        <TabPanel id={value} className="ui-tab-panel">
          {children}
        </TabPanel>
      ) : null}
    </AriaTabs>
  );
}
export function Tabs(props: TabsProps) {
  return <TabNavigation {...props} segmented={false} />;
}
export function SegmentedControl(props: TabsProps) {
  return <TabNavigation {...props} segmented />;
}
export function FilterChip({
  children,
  isSelected,
  onChange,
  count,
  onRemove,
  isDisabled = false,
}: {
  children: ReactNode;
  isSelected: boolean;
  onChange: (selected: boolean) => void;
  count?: number;
  onRemove?: () => void;
  isDisabled?: boolean;
}) {
  return (
    <span className="ui-filter-group">
      <ToggleButton
        className="ui-filter"
        isSelected={isSelected}
        onChange={onChange}
        isDisabled={isDisabled}
      >
        {children}
        {count === undefined ? null : <span className="ui-count">{count}</span>}
      </ToggleButton>
      {onRemove ? (
        <IconButton
          aria-label={`移除${typeof children === "string" ? children : "筛选"}`}
          size="inline"
          variant="text"
          onPress={onRemove}
        >
          <Icon name="close" />
        </IconButton>
      ) : null}
    </span>
  );
}
export function ChipGroup({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-label={label} className="ui-chip-group">
      {children}
    </div>
  );
}
const badgeLabels: Record<BadgeStatus, string> = {
  metadata: statusLabels.UNREVIEWED!,
  pdf: statusLabels.ASSET_READY!,
  ready: statusLabels.READY!,
  running: statusLabels.running!,
  partial: statusLabels.partial!,
  stale: "已过时",
  completed: statusLabels.completed!,
  failed: statusLabels.failed!,
  unavailable: statusLabels.UNAVAILABLE!,
};
/** Rule 5: the colour comes from the one status map; work in progress turns a ring. */
export function Badge({
  status,
  children,
}: {
  status: BadgeStatus;
  children?: ReactNode;
}) {
  return (
    <span className="ui-badge" data-tone={badgeTones[status]}>
      <span aria-hidden="true" />
      {children ?? badgeLabels[status]}
    </span>
  );
}
export function Disclosure({
  title,
  children,
  defaultExpanded = false,
}: {
  title: ReactNode;
  children: ReactNode;
  defaultExpanded?: boolean;
}) {
  return (
    <AriaDisclosure className="ui-disclosure" defaultExpanded={defaultExpanded}>
      {({ isExpanded }) => (
        <>
          <Heading>
            <AriaButton slot="trigger" className="ui-disclosure-trigger">
              <Icon name="chevron" />
              {title}
            </AriaButton>
          </Heading>
          <DisclosurePanel className="ui-disclosure-panel">
            <AnimatedPanel
              preset="collapse"
              active={isExpanded}
              layout
              maxAnimatedHeight={480}
            >
              {children}
            </AnimatedPanel>
          </DisclosurePanel>
        </>
      )}
    </AriaDisclosure>
  );
}
export interface MenuOption {
  id: string;
  label: string;
  /** Not called for an item that opens a submenu. */
  onAction: () => void;
  /** A choice or switch that is on: a check mark after the label. */
  checked?: boolean;
  /** Opens a further menu beside this item instead of acting. */
  submenu?: readonly MenuOption[];
  disabled?: boolean;
  description?: string;
  shortcut?: string;
  /** A visual mark after the label in place of a shortcut, such as a colour dot. */
  trailing?: ReactNode;
  /** Start a new group of items with a hairline above this one. */
  divider?: boolean;
  /** The menu stays open after it acts, so it can be pressed again (“放大”). */
  keepOpen?: boolean;
  /**
   * A group title: plain caption text that cannot be chosen; the items after
   * it, up to the next title or hairline, are its group (design core “菜单”).
   */
  heading?: boolean;
}
export function Menu({
  label,
  items,
  icon,
  indicator = false,
  variant,
  iconOnly = false,
  className,
  onOpenChange,
}: {
  label: string;
  items: readonly MenuOption[];
  icon?: ReactNode;
  /** Show a trailing chevron so a text trigger reads as a menu. */
  indicator?: boolean;
  variant?: "secondary" | "text";
  /** Render the trigger as a compact icon button; the label names it. */
  iconOnly?: boolean;
  className?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  // Opened again while it is still fading out, the popover stays mounted and
  // its menu would not take focus: the page stays inert and Escape is lost.
  // A new menu for each opening takes focus as on first opening.
  const [opening, setOpening] = useState(0);
  return (
    <AriaMenuTrigger
      onOpenChange={(open) => {
        if (open) setOpening((n) => n + 1);
        onOpenChange?.(open);
      }}
    >
      {iconOnly ? (
        <IconButton
          aria-label={label}
          size="inline"
          variant="text"
          icon={icon ?? <Icon name="more" />}
          {...(className ? { className } : {})}
        />
      ) : (
        <Button
          {...(icon ? { icon } : {})}
          {...(variant ? { variant } : {})}
          {...(className ? { className } : {})}
        >
          {label}
          {indicator ? <Icon name="chevron" /> : null}
        </Button>
      )}
      <AriaPopover className="ui-popover" placement="bottom end">
        <MenuItems key={opening} label={label} items={items} />
      </AriaPopover>
    </AriaMenuTrigger>
  );
}
export function MenuItems({
  label,
  items,
  autoFocus,
}: {
  label: string;
  items: readonly MenuOption[];
  autoFocus?: boolean | "first";
}) {
  // A submenu opens on the side of its item that has room for it: to the
  // right, else to the left, inside the window (spec 1.8.2 “位置”). Chosen
  // from the item's place as the pointer or focus reaches it, before it
  // opens; the popover's own flip stays as a second check.
  const [side, setSide] = useState<"end top" | "start top">("end top");
  const choose = (target: Element) => {
    const r = target.getBoundingClientRect();
    setSide(
      r.right + Math.max(r.width, 200) + 12 > window.innerWidth
        ? "start top"
        : "end top",
    );
  };
  const row = (item: MenuOption) => {
    const content = (
      <MenuItem
        key={item.submenu ? `${item.id}:open` : item.id}
        // Inside a submenu trigger the trigger node carries the item's id.
        id={item.submenu ? `${item.id}:open` : item.id}
        className="ui-menu-item"
        data-divider={item.divider || undefined}
        data-checked={item.checked || undefined}
        textValue={item.label}
        isDisabled={!!item.disabled}
        {...(item.keepOpen ? { shouldCloseOnSelect: false } : {})}
        {...(item.submenu
          ? {
              onHoverStart: (e: { target: Element }) => choose(e.target),
              onFocus: (e: { target: Element }) => choose(e.target),
            }
          : { onAction: item.onAction })}
      >
        <Text slot="label">{item.label}</Text>
        {item.submenu ? (
          <Icon name="chevron" />
        ) : (
          (item.trailing ?? (item.shortcut ? <kbd>{item.shortcut}</kbd> : null))
        )}
        {item.description ? (
          <Text slot="description" className="ui-description">
            {item.description}
          </Text>
        ) : null}
      </MenuItem>
    );
    return item.submenu ? (
      <SubmenuTrigger key={item.id}>
        {content}
        <AriaPopover
          className="ui-popover ui-submenu"
          placement={side}
          containerPadding={8}
        >
          <MenuItems label={item.label} items={item.submenu} />
        </AriaPopover>
      </SubmenuTrigger>
    ) : (
      content
    );
  };
  // A title gathers the items after it, up to the next title or hairline.
  const children: ReactNode[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!item.heading) {
      children.push(row(item));
      continue;
    }
    const first = children.length === 0,
      group: MenuOption[] = [];
    while (
      i + 1 < items.length &&
      !items[i + 1]!.heading &&
      !items[i + 1]!.divider
    )
      group.push(items[++i]!);
    children.push(
      <MenuSection key={item.id} id={item.id} className="ui-menu-section">
        <Header className="ui-menu-heading" data-divider={!first || undefined}>
          {item.label}
        </Header>
        {group.map(row)}
      </MenuSection>,
    );
  }
  return (
    <AriaMenu
      className="ui-menu"
      aria-label={label}
      {...(autoFocus !== undefined ? { autoFocus } : {})}
    >
      {children}
    </AriaMenu>
  );
}
export { AriaMenuTrigger as MenuTrigger };
function usePreviewBoundary(anchor: RefObject<Element | null>, open: boolean) {
  const [boundary, setBoundary] = useState<HTMLElement>();
  const [size, setSize] = useState<{
    width: number;
    maxWidth: number;
    maxHeight: number;
  }>();
  useLayoutEffect(() => {
    if (!open) return;
    const element = anchor.current?.closest<HTMLElement>(
      ".reader-surface, .react-reader",
    );
    if (!element) return;
    setBoundary(element);
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setSize({
        width: Math.max(0, Math.min(400, rect.width - 16)),
        maxWidth: Math.max(0, Math.min(400, rect.width - 16)),
        maxHeight: Math.max(
          0,
          Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top) - 16,
        ),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [anchor, open]);
  return {
    ...(boundary ? { boundaryElement: boundary } : {}),
    ...(size
      ? {
          maxHeight: size.maxHeight,
          style: { width: size.width, maxWidth: size.maxWidth },
        }
      : {}),
  };
}
export function Popover({
  label,
  children,
  trigger,
}: {
  label: string;
  children: ReactNode;
  trigger?: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const boundary = usePreviewBoundary(anchor, open);
  useEffect(() => {
    if (!open) return;
    // Escape also works when resize or async content leaves focus on the trigger.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [open]);
  return (
    <span ref={anchor} className="ui-popover-trigger">
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Button variant="text">{trigger ?? label}</Button>
        <AriaPopover
          className="ui-popover ui-evidence-popover"
          placement="bottom"
          containerPadding={8}
          {...boundary}
        >
          <Dialog aria-label={label} className="ui-popover-content">
            <div className="ui-popover-actions">
              <Button
                variant="text"
                size="compact"
                onPress={() => setOpen(false)}
              >
                关闭预览
              </Button>
            </div>
            {children}
          </Dialog>
        </AriaPopover>
      </DialogTrigger>
    </span>
  );
}
/** Engine-owned hover previews keep focus on their anchor; nested modal Dialog autofocus would close them during pointer entry. */
export function AnchoredPopover({
  label,
  isOpen,
  onOpenChange,
  triggerRef,
  children,
  beside,
}: {
  label: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<Element | null>;
  children: ReactNode;
  /**
   * Opens to the left of its trigger, top edges level and no wider than
   * this: a margin note that keeps off the text beside it. Without it, it
   * opens below.
   */
  beside?: number | undefined;
}) {
  const { maxHeight, ...boundary } = usePreviewBoundary(triggerRef, isOpen);
  const width =
    beside === undefined
      ? null
      : Math.min(beside, boundary.style?.width ?? beside);
  return (
    <AriaPopover
      className="ui-popover ui-evidence-popover"
      placement={width === null ? "bottom" : "left top"}
      containerPadding={8}
      {...boundary}
      // Beside, the height is the positioner's own: content read after it
      // opens moves it up to fit rather than being cut at the window's edge.
      {...(width === null
        ? maxHeight === undefined
          ? {}
          : { maxHeight }
        : { style: { width, maxWidth: width } })}
      trigger="PreviewTrigger"
      aria-label={label}
      triggerRef={triggerRef}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isNonModal
    >
      <div className="ui-popover-content">{children}</div>
    </AriaPopover>
  );
}
export function Tooltip({
  text,
  wide = false,
  children,
}: {
  /** Short hint text, or a small read-only preview when `wide`. */
  text: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <TooltipTrigger delay={500} closeDelay={0}>
      {children}
      <AriaTooltip
        className={wide ? "ui-tooltip ui-tooltip-wide" : "ui-tooltip"}
        {...(wide ? { placement: "bottom start" as const } : {})}
      >
        {text}
      </AriaTooltip>
    </TooltipTrigger>
  );
}
