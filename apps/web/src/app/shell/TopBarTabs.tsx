import { Button, IconButton, Menu } from "../components/index.js";
import {
  commandItem,
  type ReaderCommand,
} from "../features/reader/input/commands.js";
import type { TopBarLayout } from "../features/reader/geometry.js";
import { Icon } from "./icon.js";
import type { PaperTab } from "./paper-tabs.js";

/**
 * The open papers and manuscripts in the top bar (page specs “顶栏”): below
 * 1180 px only the current one shows, the others in a menu; below 640 px no
 * tab shows (spec 1.3).
 */
export function TopBarTabs({
  tabs,
  currentId,
  layout,
  commands,
  onShow,
  onClose,
  onMenu,
}: {
  tabs: readonly PaperTab[];
  currentId: string | null;
  layout: TopBarLayout["tabs"];
  /** The tab's own menu (spec 1.8.3). */
  commands: (on: string) => ReaderCommand[];
  onShow: (tab: PaperTab) => void;
  onClose: (id: string) => void;
  onMenu: (on: string, x: number, y: number, keyboard: boolean) => void;
}) {
  if (layout === "none") return null;
  const current = tabs.find((tab) => tab.id === currentId),
    others = tabs.filter((tab) => tab.id !== currentId),
    unit = others.some((tab) => tab.manuscript) ? "个" : "篇";
  const shown = layout === "all" ? tabs : current ? [current] : [];
  return (
    <div
      className="workspace-tabs reader-topbar-tabs"
      role="navigation"
      aria-label="阅读标签"
    >
      {shown.map((tab) => (
        <div
          className="paper-tab"
          key={tab.id}
          title={tab.title}
          data-selected={currentId === tab.id || undefined}
          data-paper-tab={tab.id}
          // Spec 1.8.3: the middle button closes a tab, with no autoscroll.
          onMouseDown={(event) => {
            if (event.button === 1) event.preventDefault();
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            onClose(tab.id);
          }}
          onContextMenu={(event) => {
            if (event.shiftKey) return;
            event.preventDefault();
            onMenu(tab.id, event.clientX, event.clientY, false);
          }}
        >
          <Button
            variant="text"
            aria-current={currentId === tab.id ? "page" : false}
            icon={<Icon name={tab.manuscript ? "write" : "file"} />}
            onPress={() => onShow(tab)}
          >
            {tab.title}
          </Button>
          <IconButton
            size="inline"
            variant="text"
            aria-label={`关闭${tab.manuscript ? "稿件" : "文献"} ${tab.title}`}
            icon={<Icon name="close" />}
            onPress={() => onClose(tab.id)}
          />
        </div>
      ))}
      {layout !== "all" && others.length ? (
        <Menu
          label={
            current
              ? `另 ${others.length} ${unit}`
              : `打开的 ${others.length} ${unit}`
          }
          variant="text"
          className="reader-topbar-others"
          items={[
            ...others.map((tab) => ({
              id: tab.id,
              label: tab.title,
              onAction: () => onShow(tab),
            })),
            // Spec 1.3: the batch closes end the menu.
            ...(current
              ? commands(current.id)
                  .filter(
                    (command) =>
                      command.id === "tab-close-others" ||
                      command.id === "tab-close-all",
                  )
                  .map((command, index) =>
                    commandItem(command, {
                      id: `${command.id}-menu`,
                      divider: index === 0,
                    }),
                  )
              : []),
          ]}
        />
      ) : null}
    </div>
  );
}
