import { EmptyState } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useUrlState } from "../../data/url.js";
import { TaskDetailPage } from "./TaskDetail.js";
import { TaskList } from "./TaskList.js";
import "./tasks.css";

/** “任务”: the list, or the task its address names. */
export default function Tasks() {
  const api = useApi(),
    id = useUrlState().parameters.get("task");
  if (api.kind !== "workspace")
    return (
      <EmptyState
        title="此入口不提供持久任务控制"
        description="请使用完整 Web 工作台查看运行中的任务。"
      />
    );
  return id ? <TaskDetailPage key={id} id={id} /> : <TaskList />;
}
