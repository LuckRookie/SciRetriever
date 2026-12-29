import { createLogger } from "../logging/index.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";

const logger = createLogger("application");

/**
 * Keeps the library's stored states up with its changes: looks every 5
 * seconds, and refreshes on the background connection when there is something.
 */
export class LibraryStateRefresh {
  private readonly stop = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private check: Promise<void> | undefined;
  constructor(
    private readonly database: Pick<SqliteWorker, "libraryStatePending">,
    private readonly background: () => Pick<
      SqliteWorker,
      "refreshLibraryStateInBackground"
    >,
  ) {}

  start(delay = 25): void {
    const { signal } = this.stop;
    if (signal.aborted) return;
    this.timer = setTimeout(() => {
      this.check = this.refresh()
        .catch(() => {
          if (!signal.aborted)
            logger.warn("Library state refresh failed", {
              code: "library-state-refresh-failed",
            });
        })
        .finally(() => {
          this.check = undefined;
          this.start(5_000);
        });
    }, delay);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.stop.abort();
    await this.check;
  }

  private async refresh(): Promise<void> {
    if (await this.database.libraryStatePending())
      await this.background().refreshLibraryStateInBackground(this.stop.signal);
  }
}
