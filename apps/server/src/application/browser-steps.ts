import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BROWSER_STEPS_MAX,
  parseBrowserFrameRequest,
  parseBrowserStepsRequest,
  type BrowserStep,
  type BrowserSteps,
  type WorkbenchActionRecord,
} from "@sciretriever/contracts";
import { createLogger } from "../logging/index.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { presentWorkbenchAction } from "../workbench/source-presentation.js";

const log = createLogger("browser-steps");

/** `<library>/agent-frames/<session_id>/<frame>.jpg`, beside the catalog. */
export function agentFramesDirectory(catalogPath: string): string {
  return join(dirname(catalogPath), "agent-frames");
}
const framePath = (directory: string, session_id: string, frame: string) => {
  const id = parseBrowserFrameRequest({ session_id, frame });
  return join(directory, id.session_id, `${id.frame}.jpg`);
};

/** Steps wait this long, to be written together between two decisions. */
const WRITE_DELAY_MS = 1000;

interface WaitingStep {
  readonly session_id: string;
  readonly record: WorkbenchActionRecord;
  readonly image: Uint8Array | null;
}

/**
 * Keeps each step of a browser session, and the picture the Agent decided it
 * on, for as long as the session's record. Recording never waits and never
 * fails: the acquisition does not depend on it. The Agent does wait for its
 * conversation to be written, by the same writer, so steps are not written one
 * by one just then.
 */
export class BrowserStepStore {
  private waiting: WaitingStep[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> = Promise.resolve();
  constructor(
    private readonly database: Pick<SqliteWorker, "review">,
    private readonly directory: string,
  ) {}
  record(
    session_id: string,
    record: WorkbenchActionRecord,
    image: Uint8Array | null,
  ): void {
    this.waiting.push({ session_id, record, image });
    this.timer ??= setTimeout(() => void this.write(), WRITE_DELAY_MS).unref();
  }
  private write(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.waiting;
    this.waiting = [];
    if (batch.length)
      this.pending = this.pending
        .then(async () => {
          const steps = [];
          for (const { session_id, record, image } of batch) {
            const frame = image && (await this.saveFrame(session_id, image));
            steps.push({
              session_id,
              step: { ...record, ...(frame ? { frame } : {}) },
            });
          }
          await this.database.review("browser-steps-append", { steps });
        })
        .catch(() => {
          log.warn("browser_steps_not_kept", { code: "browser-step" });
        });
    return this.pending;
  }
  private async saveFrame(session_id: string, image: Uint8Array) {
    // Named by its bytes: the steps made on one picture share one file.
    const frame = createHash("sha256").update(image).digest("hex");
    try {
      const path = framePath(this.directory, session_id, frame);
      if (await stat(path).catch(() => null)) return frame;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const partial = `${path}.${randomUUID()}.tmp`;
      await writeFile(partial, image, { mode: 0o600, flag: "wx" });
      await rename(partial, path);
      return frame;
    } catch {
      log.warn("browser_frame_not_kept", { code: "browser-frame", session_id });
      return null;
    }
  }
  /**
   * Removes the pictures of sessions that are gone, and of those that began
   * before `before` and never ended because their process did not.
   */
  async clean(before: string): Promise<void> {
    try {
      const names = await readdir(this.directory).catch(() => []);
      for (let at = 0; at < names.length; at += 1000) {
        const ids = names.slice(at, at + 1000);
        const kept = new Set(
          await this.database.review<string[]>("sessions-kept", {
            ids,
            before,
          }),
        );
        for (const id of ids)
          if (!kept.has(id))
            await rm(join(this.directory, id), {
              recursive: true,
              force: true,
            });
      }
    } catch {
      log.warn("browser_frames_not_cleaned", { code: "browser-frames" });
    }
  }
  /** Writes what is waiting. */
  close(): Promise<void> {
    return this.write();
  }
}

/**
 * A page opens before the Agent looks at it: its opening shows what the Agent
 * then saw there, unless a person did something in between.
 */
function withFirstLook(steps: readonly BrowserStep[]): BrowserStep[] {
  const seen = new Map<string, string>();
  const shown = [...steps];
  for (let at = shown.length - 1; at >= 0; at--) {
    const step = shown[at]!;
    const page = JSON.stringify([
      step.session_id,
      step.page_id,
      step.document_generation,
      step.viewport,
    ]);
    if (step.actor === "human") seen.delete(page);
    else if (step.frame) seen.set(page, step.frame);
    else if (step.kind === "navigation" || step.kind === "tab-switch") {
      const frame = seen.get(page);
      if (frame) shown[at] = { ...step, frame };
    }
  }
  return shown;
}

/** What the browser did for one paper of one task, a running session included. */
export async function readBrowserSteps(
  review: (action: "browser-steps", value: unknown) => Promise<unknown>,
  value: unknown,
): Promise<BrowserSteps | null> {
  const request = parseBrowserStepsRequest(value);
  const found = (await review("browser-steps", {
    ...request,
    limit: BROWSER_STEPS_MAX,
  })) as { steps: BrowserStep[]; truncated: boolean } | null;
  return (
    found && {
      ...request,
      steps: withFirstLook(found.steps).map(presentWorkbenchAction),
      truncated: found.truncated,
    }
  );
}

/** Null when it was never kept, or is gone with its session. */
export async function readBrowserFrame(
  directory: string,
  request: { readonly session_id: string; readonly frame: string },
): Promise<Uint8Array | null> {
  try {
    return await readFile(
      framePath(directory, request.session_id, request.frame),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
