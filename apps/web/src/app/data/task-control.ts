import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "./api.js";
import { useApi } from "./query.js";
import type { TaskAction } from "./tasks.js";

/** What a refused control means, in words (31.6). */
const CONFLICTS: Readonly<Record<string, string>> = {
  "processing-terminal": "该任务已结束，无法再操作；状态已刷新。",
  "processing-resume-required": "该任务需通过“继续”恢复；状态已刷新。",
};
/** Asked once before a task is stopped, wherever that is. */
export const STOP_CONFIRM = {
  title: "停止此任务？",
  description: "已完成的部分予以保留，其余不再执行。",
  confirmLabel: "停止",
};
export const ACTION_NAMES: Readonly<Record<TaskAction, string>> = {
  start: "启动",
  pause: "暂停",
  resume: "继续",
  retry: "重试",
  cancel: "停止",
};

/**
 * A task's controls. One that moved on since the page read it (another tab,
 * the CLI, a restart) answers in words and is read again; what else goes
 * wrong is the button's to say.
 */
export function useTaskControl() {
  const api = useApi(),
    queries = useQueryClient();
  return async (id: string, action: TaskAction): Promise<string | null> => {
    let notice: string | null = null;
    try {
      await api.request(`/api/tasks/${encodeURIComponent(id)}/${action}`, {});
    } catch (error) {
      const said = error instanceof ApiError ? CONFLICTS[error.code] : null;
      if (!said) throw error;
      notice = said;
    }
    await queries.invalidateQueries({ queryKey: ["tasks"] });
    return notice;
  };
}
