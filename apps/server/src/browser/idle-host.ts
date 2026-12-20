import { BrowserHostError, type BrowserHost } from "./host.js";
import type {
  BrowserArticleFlowPageSource,
  BrowserDeliveryRequest,
} from "./boundary.js";

/**
 * Idle shutdown timeout for the production BrowserHost (5 minutes).
 *
 * Long enough to keep a warm Chromium instance across consecutive articles in
 * a batch, follow-up web captures, or brief operator pauses without repeating
 * multi-second cold launches, while short enough to reclaim idle Chromium
 * memory well before the 30-minute member-library timeout (and continuously
 * for the always-on admin library).
 */
export const BROWSER_HOST_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export type ManagedRawBrowserHost = Pick<
  BrowserHost,
  "start" | "openPage" | "close"
> &
  Partial<Pick<BrowserHost, "setSessionNetworkAccess" | "stopSessionNetwork">>;

/**
 * Owns a reusable BrowserHost lifecycle with idle auto-shutdown.
 *
 * - Never closes while any `openPage` call or opened page handle is active, so
 *   in-flight PDF acquisition tasks and web capture sessions cannot be interrupted.
 * - After the last active page closes and `idleTimeoutMs` elapses with zero
 *   activity, closes the underlying BrowserHost to release Chromium and its
 *   profile lock, then constructs a fresh host transparently on the next use.
 * - Any new `openPage` arriving while an idle close is still draining awaits
 *   that close before starting the replacement host (preventing profile-lock races).
 */
export class IdleBrowserHostController implements BrowserArticleFlowPageSource {
  private currentHost: ManagedRawBrowserHost | null;
  private started = false;
  private activePages = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleClosing: Promise<void> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly createHost: () => ManagedRawBrowserHost,
    private readonly idleTimeoutMs: number = BROWSER_HOST_IDLE_TIMEOUT_MS,
  ) {
    // Eagerly construct the initial host so option/runtime validation matches
    // direct construction while remaining lazy about launching Chromium.
    this.currentHost = createHost();
  }

  async openPage(request: BrowserDeliveryRequest) {
    const identity = request.session_identity;
    if (!identity)
      throw new TypeError("Browser article identity is unavailable");
    if (this.closed) throw new BrowserHostError();

    this.activePages++;
    this.clearTimer();
    let active = true;
    const releaseActive = () => {
      if (!active) return;
      active = false;
      this.activePages = Math.max(0, this.activePages - 1);
      this.scheduleIdleIfNeeded();
    };

    try {
      while (this.idleClosing) await this.idleClosing;
      if (this.closed) throw new BrowserHostError();
      if (!this.currentHost) {
        this.currentHost = this.createHost();
        this.started = false;
      }
      const host = this.currentHost;
      try {
        await host.start();
        this.started = true;
      } catch (error) {
        if (this.currentHost === host) {
          this.currentHost = null;
          this.started = false;
          await Promise.resolve()
            .then(() => host.close())
            .catch(() => undefined);
        }
        throw error;
      }
      const page = await host.openPage(
        request.start_url ?? undefined,
        identity,
        request.signal,
        {
          retainNavigationFailure: true,
          ...(request.on_request_dispatched
            ? { on_request_dispatched: request.on_request_dispatched }
            : {}),
        },
      );
      return {
        page,
        session_id: identity.session_id,
        setNetworkAccess: (allowed: boolean) =>
          host.setSessionNetworkAccess?.(identity.session_id, allowed),
        stopNetwork: () =>
          host.stopSessionNetwork?.(identity.session_id) ?? Promise.resolve(),
        close: async () => {
          try {
            await page.close();
          } finally {
            releaseActive();
          }
        },
      };
    } catch (error) {
      releaseActive();
      throw error;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.clearTimer();
    this.closePromise = (async () => {
      if (this.idleClosing) await this.idleClosing;
      const host = this.currentHost;
      this.currentHost = null;
      this.started = false;
      if (host) await host.close();
    })();
    return this.closePromise;
  }

  private clearTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleIfNeeded(): void {
    if (
      this.closed ||
      this.activePages > 0 ||
      !this.started ||
      !this.currentHost ||
      this.idleClosing ||
      !Number.isFinite(this.idleTimeoutMs) ||
      this.idleTimeoutMs <= 0
    )
      return;
    this.clearTimer();
    this.idleTimer = setTimeout(() => {
      void this.closeIdle();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private async closeIdle(): Promise<void> {
    this.idleTimer = undefined;
    if (
      this.closed ||
      this.activePages > 0 ||
      !this.started ||
      !this.currentHost ||
      this.idleClosing
    )
      return;
    const host = this.currentHost;
    this.currentHost = null;
    this.started = false;
    const closing = Promise.resolve()
      .then(() => host.close())
      .catch(() => undefined)
      .finally(() => {
        if (this.idleClosing === closing) this.idleClosing = null;
      });
    this.idleClosing = closing;
    await closing;
  }
}
