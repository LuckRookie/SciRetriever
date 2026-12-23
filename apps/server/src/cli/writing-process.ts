import { fork, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createLogger } from "../logging/index.js";
import type { PortalWriting } from "../workbench/writing-forward.js";

const log = createLogger("web.writing");

const RESTART_MS = 10_000;
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 15_000;
const EXIT_SEEN_MS = 2_000;

export interface WritingProcessOptions {
  readonly entry?: string;
  readonly restartMs?: number;
}

/**
 * The writing process as the portal keeps it (technical 11 §1): started by the
 * first request, started again by the next one after it died.
 */
export class WritingProcess implements PortalWriting {
  private child: ChildProcess | undefined;
  private exited: Promise<void> = Promise.resolve();
  private ready: Promise<string | null> | undefined;
  private startedAt = -Infinity;
  private readonly stopping = new AbortController();

  constructor(
    private readonly home: string,
    private readonly resolveSocket: () => Promise<string>,
    private readonly options: WritingProcessOptions = {},
  ) {}

  /** Ends at once when the portal stops. */
  private pause(ms: number): Promise<void> {
    return delay(ms, undefined, { signal: this.stopping.signal }).catch(
      () => undefined,
    );
  }

  async socket(failed = false): Promise<string | null> {
    if (failed && this.child)
      await Promise.race([this.exited, this.pause(EXIT_SEEN_MS)]);
    if (this.stopping.signal.aborted) return null;
    return (this.ready ??= this.start());
  }

  private async start(): Promise<string | null> {
    const wait =
      this.startedAt + (this.options.restartMs ?? RESTART_MS) - Date.now();
    if (wait > 0) await this.pause(wait);
    if (this.stopping.signal.aborted) return null;
    let socket: string;
    try {
      socket = await this.resolveSocket();
    } catch (error) {
      const { code = "unknown", reason = String(error) } = error as {
        code?: string;
        reason?: string;
      };
      log.error(`writing-socket-unavailable: ${reason}`, { code });
      this.ready = undefined;
      return null;
    }
    if (this.stopping.signal.aborted) return null;
    this.startedAt = Date.now();
    const child = fork(
      this.options.entry ??
        fileURLToPath(
          new URL(
            import.meta.url.endsWith(".ts")
              ? "../../dist/writing/main.js"
              : "../writing/main.js",
            import.meta.url,
          ),
        ),
      [],
      {
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    this.child = child;
    return new Promise<string | null>((done) => {
      const timer = setTimeout(() => {
        log.error("writing-start-timeout");
        child.kill("SIGKILL");
      }, START_TIMEOUT_MS);
      child.once("message", () => {
        clearTimeout(timer);
        done(socket);
      });
      const gone = (how: string) => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = undefined;
          this.ready = undefined;
          if (!this.stopping.signal.aborted)
            log.error(`writing-exited: ${how}`);
        }
        done(null);
      };
      this.exited = new Promise((exit) => {
        child.once("exit", (code, signal) => {
          gone(signal ?? `code ${code}`);
          exit();
        });
      });
      child.on("error", (error) => gone(String(error)));
      child.send({ command: "start", home: this.home, socket_path: socket });
    });
  }

  /** It writes what it has received, and goes. */
  async stop(): Promise<void> {
    this.stopping.abort();
    const { child } = this;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        log.error("writing-stop-timeout");
        child.kill("SIGKILL");
      }, STOP_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      if (child.connected) child.send({ command: "stop" }, () => undefined);
    });
  }
}
