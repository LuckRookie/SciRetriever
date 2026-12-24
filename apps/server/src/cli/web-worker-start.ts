import type { WebWorkerStart } from "./web-supervisor.js";

/** The first message, from this very portal and with all that a library needs. */
export const isStart = (
  m: Record<string, unknown>,
): m is Record<string, unknown> & WebWorkerStart =>
  m.command === "start" &&
  m.version === 1 &&
  m.parent_pid === process.ppid &&
  Number.isSafeInteger(m.generation) &&
  typeof m.runtime_id === "string" &&
  typeof m.account_id === "string" &&
  m.account_id.length > 0 &&
  (m.role === "admin" || m.role === "member") &&
  typeof m.library_home === "string" &&
  m.library_home.startsWith("/") &&
  typeof m.system_home === "string" &&
  m.system_home.startsWith("/") &&
  typeof m.socket_path === "string" &&
  m.socket_path.startsWith("/") &&
  typeof m.portal_host === "string" &&
  typeof m.portal_port === "number" &&
  typeof m.portal_origin === "string" &&
  typeof m.startup_permit === "string" &&
  m.startup_permit.length > 0;
