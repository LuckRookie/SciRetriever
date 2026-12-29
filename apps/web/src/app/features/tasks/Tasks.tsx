import { useRef } from "react";
import { EmptyState } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useUrlState } from "../../data/url.js";
import {
  SideColumnResizer,
  useMedia,
  useSideColumn,
  useWide,
  type SideColumnRules,
} from "../../shell/side-column.js";
import { TaskWidePage } from "./TaskDetail.js";
import { TaskList } from "./TaskList.js";
import { TaskPanel } from "./TaskPanel.js";
import "./tasks.css";

/** The list keeps this much, enough for its rows on two lines or three. */
const LIST_LEAST = 360;
const COLUMN: SideColumnRules = {
  key: "sciretriever:tasks:panel-width:v1",
  variable: "--task-panel-width",
  min: 360,
  max: () =>
    (document.querySelector(".workspace-content")?.clientWidth ??
      document.documentElement.clientWidth) - LIST_LEAST,
  limit: `calc(100vw - var(--split-side, 0px) - ${LIST_LEAST}px)`,
};

/**
 * “任务”: the list, the task its address names beside it, or that task on the
 * wide page. A phone has no larger picture than the panel's.
 */
export default function Tasks() {
  const api = useApi(),
    { parameters } = useUrlState(),
    id = parameters.get("task");
  const wide = useWide(),
    phone = useMedia("(max-width: 719px)");
  const page = useRef<HTMLDivElement>(null),
    column = useSideColumn(COLUMN, page);
  if (api.kind !== "workspace")
    return (
      <EmptyState
        title="此入口不提供持久任务控制"
        description="请使用完整 Web 工作台查看运行中的任务。"
      />
    );
  if (id && parameters.has("wide") && !phone)
    return <TaskWidePage key={id} id={id} />;
  return (
    <div ref={page} className="task-list-page" style={column.style}>
      <TaskList open={id} covered={!!id && !wide} />
      {id && wide ? (
        <SideColumnResizer column={column} label="调整任务详情宽度" />
      ) : null}
      {id ? <TaskPanel key={id} id={id} covers={!wide} /> : null}
    </div>
  );
}
