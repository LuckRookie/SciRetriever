/** As long as a person's hand on the page may rest before the Agent goes on. */
const RETURN_MS = 10_000;

/**
 * What becomes of a page whose controller has gone without handing it back: a
 * closed tab, a lost connection. The Agent stands still for as long as it
 * would for a resting hand and goes on; the page is seen anew before it acts.
 * What a person paused on purpose waits for a person.
 */
export class ControllerReturn {
  /** Paused by a person's 暂停会话, not by the controller's going. */
  onPurpose = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly goOn: () => void) {}
  gone(): void {
    if (this.onPurpose) return;
    this.taken();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.goOn();
    }, RETURN_MS);
    this.timer.unref();
  }
  /** Someone has the page again; true when nothing but the going held it. */
  taken(): boolean {
    const waiting = this.timer !== undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    return waiting;
  }
}
