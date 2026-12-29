import {
  ContractValidationError,
  parseWorkbenchActionRecord,
  type WorkbenchActionRecord,
} from "./index.js";
import { exact, failField } from "./search-request.js";

/** One read returns at most this many steps, and says so when there are more. */
export const BROWSER_STEPS_MAX = 2000;

/** The steps the browser made for one paper of one task. */
export interface BrowserStepsRequest {
  readonly job_id: string;
  readonly literature_id: string;
}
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
/** In the order they happened; `seq` counts within one session. */
export interface BrowserSteps extends BrowserStepsRequest {
  readonly steps: readonly BrowserStep[];
  readonly truncated: boolean;
}

/** Both ids become names of a directory and a file: no dot, no separator. */
const SESSION = /^[A-Za-z0-9_-]{1,128}$/u;
const FRAME = /^[0-9a-f]{64}$/u;
const TASK_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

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
export function parseBrowserStepsRequest(value: unknown): BrowserStepsRequest {
  const r = exact(value, ["job_id", "literature_id"]);
  return Object.freeze({
    job_id: id(r.job_id, TASK_ID, "job_id"),
    literature_id: id(r.literature_id, TASK_ID, "literature_id"),
  });
}
export function parseBrowserStep(value: unknown): BrowserStep {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError();
  const { session_id, frame, ...record } = value as Record<string, unknown>;
  return Object.freeze({
    ...parseWorkbenchActionRecord(record),
    session_id: id(session_id, SESSION, "session_id"),
    ...(frame === undefined ? {} : { frame: id(frame, FRAME, "frame") }),
  });
}
/** `null` where the task does not exist in this library. */
export function parseBrowserSteps(value: unknown): BrowserSteps | null {
  if (value === null) return null;
  const r = exact(value, ["job_id", "literature_id", "steps", "truncated"]);
  if (!Array.isArray(r.steps) || r.steps.length > BROWSER_STEPS_MAX)
    failField("steps", "must be a bounded list");
  if (typeof r.truncated !== "boolean")
    failField("truncated", "must be a boolean");
  return Object.freeze({
    ...parseBrowserStepsRequest({
      job_id: r.job_id,
      literature_id: r.literature_id,
    }),
    steps: Object.freeze(r.steps.map(parseBrowserStep)),
    truncated: r.truncated,
  });
}
