import type { WorkbenchActionRecord } from "./index.js";
import { exact, failField } from "./search-request.js";

/** One read returns at most this many steps. */
export const BROWSER_STEPS_MAX = 2000;

/** An activity record as the live viewer shows it, kept with its session. */
export interface BrowserStep extends WorkbenchActionRecord {
  readonly session_id: string;
  /**
   * The screenshot the Agent decided this step on, for `browserFramePath`. It
   * covers exactly `viewport`, so `point` is a place in it by proportion.
   * Absent for a step of a person or the platform, and when no picture was kept.
   */
  readonly frame?: string;
}
/** Both ids become names of a directory and a file: no dot, no separator. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/u;
const FRAME = /^[0-9a-f]{64}$/u;

function id(value: unknown, shape: RegExp, field: string): string {
  if (typeof value !== "string" || !shape.test(value))
    failField(field, "invalid value");
  return value;
}
export interface BrowserFrameRequest {
  readonly session_id: string;
  readonly frame: string;
}
export function parseBrowserFrameRequest(value: unknown): BrowserFrameRequest {
  const r = exact(value, ["session_id", "frame"]);
  return Object.freeze({
    session_id: id(r.session_id, SESSION, "session_id"),
    frame: id(r.frame, FRAME, "frame"),
  });
}
/** GET, `image/jpeg`; 404 once the task's seven days are over. */
export function browserFramePath(value: BrowserFrameRequest): string {
  const { session_id, frame } = parseBrowserFrameRequest(value);
  return `/api/v1/query/browser-frames/${session_id}/${frame}`;
}
