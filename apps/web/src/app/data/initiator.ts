import type { TaskInitiator } from "@sciretriever/contracts";

/**
 * Who started something, by name (page specs “任务”: 发起方): the one place
 * for these words, for tasks and batches alike. Who it was is decided by the
 * contracts' `taskInitiator`.
 */
export const initiatorName = ({ kind, name }: TaskInitiator): string =>
  name ??
  {
    person: "本人",
    agent: "Agent",
    "command-line": "命令行",
    system: "系统",
    unknown: "未记录",
  }[kind];
